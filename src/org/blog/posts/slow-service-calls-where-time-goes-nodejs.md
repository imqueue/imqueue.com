---
layout: post.html
permalink: /blog/slow-service-calls-where-time-goes-nodejs/
templateEngineOverride: md
title: "Why is this service call slow? Splitting a call's time into handler, wait and transit"
summary: "A call to another service takes 200 ms and the method itself takes 10. The other 190 ms went somewhere: a queue, a hook, a busy caller, a big message. @imqueue/rpc stamps every call so one function, callTiming(), splits it into four numbers. We slowed calls down six different ways and each one showed up in a different number. Here is how to read them, and what each one tells you to fix."
description: "A measured guide to diagnosing slow RPC calls in Node.js with @imqueue/rpc callTiming(): split each call into handled, waited and transit time from an afterCall hook, and learn which number a slow query, a slow hook, a saturated service, a busy caller and a large message each move."
keywords: "slow microservice calls nodejs, rpc latency breakdown, where does request latency go, measure latency between services, queue wait time vs processing time, imqueue calltiming, imqueue aftercall hook, node.js service latency, slow rpc call"
date: 2026-12-08
author: serhiy-morenko
illustration: call-timing
topics: [observability, performance, rpc]
ogType: article
---

The dashboard says the call from Orders to Reports takes 200 ms. You open
Reports, find the method, time it, and it takes 10 ms. Where did the other 190
go?

That gap is where most "slow service" investigations stall. The time between
pressing send and getting an answer passes through several places: the
caller's own process, the queue, the service before it reaches your method,
the method itself, and the way back. A single duration can't say which one
was slow, so people guess, and the usual guess is the database.

Since version 3.10, `@imqueue/rpc` records enough on every call to settle it.
The client notes when it sent the call; the service notes when it took the
call off the queue, when it entered your method and when it left it. One
function, `callTiming()`, turns that into four numbers. This post shows how to
collect them and how to read them, using six slow calls we caused on purpose.

**Everything below was measured** with `@imqueue/rpc` 3.14.1 and
`@imqueue/core` 3.12.1 on Node.js 26, against Redis 7.4, with the client and
the service on one machine, one service instance unless stated. Each scenario ran three times; figures
are the median and the 95th percentile in milliseconds, and the ranges cover
all three runs.

## The short version

- **Four numbers per call.** `total` is the whole round trip. `handled` is
  time inside your method. `waited` is time in the service before your method
  started. `transit` is everything else: the trips through the queue in both
  directions, time spent waiting in the queue, and the caller's own delay in
  reading the answer.
- **Each kind of slowness moves one number.** A slow query moved `handled`. A
  slow `beforeCall` hook moved `waited`. A busy service, a busy caller, a large
  message and a service that was down all moved `transit`.
- **A busy service shows up as transit, not as waiting.** Calls to a service
  that's working at full stretch wait in the queue, not inside the service.
  Measured: `handled` 10 ms, `transit` 190 ms. A second instance halved it.
- **It costs one hook.** Call `callTiming()` from the client's `afterCall`
  hook and log or chart what it returns.

## The four numbers

When a client calls a service, the call is stamped at four moments:

1. the client stamps `sentAt` just before it hands the call to the queue;
2. the service stamps `received` when it takes the call off the queue;
3. the service stamps `started` as it enters your method;
4. the service stamps `finished` as your method returns.

The answer arrives back at the client at a fifth moment. From those,
`callTiming()` computes:

| Number | From | To | Whose clock |
|---|---|---|---|
| `total` | the call is sent | the answer arrives | the caller's |
| `handled` | the method starts | the method returns | the service's |
| `waited` | the call leaves the queue | the method starts | the service's |
| `transit` | everything in `total` that isn't `handled` or `waited` | | |

Each number is the difference between two readings of **the same clock**.
`total` uses only the caller's clock, and `handled` and `waited` only the
service's. Two machines whose clocks disagree by a second still produce exact
figures, because no number ever subtracts one machine's time from the
other's.

`waited` covers what the service does before your method runs: reading its
own description, checking the arguments, and running your `beforeCall` hook.
`handled` covers your method, and a `wrapCall` hook if you have one, since it
wraps the method.

## Collecting them

Add an `afterCall` hook to the client. It runs as each answer arrives:

~~~typescript
import { callTiming, IMQRPCRequest, IMQRPCResponse } from '@imqueue/rpc';
import { reports } from './clients/Reports'; // imq client generate Reports

const client = new reports.ReportsClient({
    afterCall: async (req: IMQRPCRequest, res?: IMQRPCResponse) => {
        const t = callTiming(req, res);

        if (!t) {
            return; // no answer (a timeout), or one side older than 3.10
        }

        if (t.total > 100) {
            console.warn('slow call', {
                method: req.method,
                total: t.total,
                handled: t.handled,
                waited: t.waited,
                transit: t.transit,
            });
        }
    },
});
~~~

Logging only the slow calls keeps the log quiet. To see trends, send the four
numbers to whatever histogram you already use, labelled by method; the
percentiles of `transit` and `handled` side by side answer most questions on
their own.

`callTiming()` returns `null` when there is nothing to split: a call that
timed out has no answer, and a client or service older than `@imqueue/rpc`
3.10 doesn't record its half. Count those separately instead of treating them
as zero.

## Six slow calls, and the number each one moved

We built one service with four methods and slowed calls down in six ways.
Every row below is a real measurement; the slow part was the only thing
changed.

| What was slow | total | handled | waited | transit |
|---|---|---|---|---|
| Nothing slow | 0 / 1 | 0 / 0 | 0 / 0 | 0 / 1 |
| 50 ms query | 51–52 / 53–54 | **50 / 51** | 0 / 0–1 | 1–2 / 3–4 |
| 20 ms hook | 21 / 22 | 0 / 0 | **20 / 21** | 1 / 2 |
| Busy service | 200 / 200–201 | 10 / 10 | 0 / 0 | **190 / 190–191** |
| Busy caller | 30 / 30 | 0 / 0 | 0 / 0–1 | **30 / 30** |
| 4 MB argument | 19–20 / 26–28 | 0 / 0 | 0 / 1 | **19–20 / 25–28** |
| Service down 2 s | 2011–2017 | 0 | 0 | **2011–2017** |

{.figures}

Median / 95th percentile, milliseconds. The hook was a `beforeCall` hook on the service; the
busy service had 20 callers asking for 10 ms of CPU each; the busy caller spent 30 ms of its own CPU after sending. Below are the rows one at a
time.

### A slow query moves `handled`

The method awaited 50 ms, the way a database query or a call to an outside API
would. `handled` was 50, and the rest of the trip added 1–2 ms. This is the
case people assume they have, and when `handled` is the big number, the fix
really is in the method: the query, an index, a cache, or
[one batched call instead of many](/blog/graphql-n-plus-1-microservices/).

### A slow hook moves `waited`

We added a `beforeCall` hook to the service that took 20 ms, like a token check
against another system. `handled` stayed at 0; `waited` went to 20. Timing your
method would never have found this, because the time is spent before the
method starts.

### A busy service moves `transit`, not `waited`

This is the one that surprises people. Twenty callers each asked for a report
that took 10 ms of CPU. `handled` was 10 ms, exactly as designed. But `total`
was 200 ms, and **190 of it was transit**. `waited` stayed at 0.

The reason is where the waiting happens. A Node.js process runs one piece of
JavaScript at a time, so CPU work can't overlap. While the service was busy,
it didn't take the next call off the queue; the calls waited in Redis. From
the service's side, each call started the moment it was received. The wait
before that is the queue, and the queue is part of transit.

So a large `transit` with a small `handled` on a busy service means *not
enough service*. With a second instance, the same load gave `total` 100 ms
and `transit` 90 ms, half. That's the signal
[scaling on queue depth](/blog/autoscaling-nodejs-services-on-queue-depth/)
reacts to.

### A busy caller moves `transit` too

The caller sent the call and then spent 30 ms of its own CPU before it got
around to reading the answer. The service answered in under a millisecond, and
transit was exactly 30 ms. The answer was waiting; the caller wasn't
listening.

If `transit` is high only from one caller and the service looks idle, look at
the caller: a long synchronous loop, a big `JSON.parse`, or several services
sharing one process all cause this.

### A large message moves `transit`

A 4 MB argument took 19–20 ms at the median, all of it transit: the message
has to be serialised, written to Redis, read back and parsed, and then the
answer makes the trip again.

By default the answer carries a copy of the request, so a large argument
travels back with it. From 3.13, a service can turn that off with
`echoRequest: false`; the reply then carries only who called and which
method. With the same 4 MB argument, the median went from **19–20 ms to 10–11
ms**. Your hooks and the service's log still see the full request.

If the large part is the data itself, not the echo,
[compressing large messages](/blog/compress-large-messages-zstd-nodejs/) is
the next step.

### A service that is down moves `transit`

We sent 20 calls to a service that wasn't running yet, and started it 2
seconds later. Every call was answered, in 2,011–2,017 ms, and every
millisecond of that was transit. The calls waited in the queue, exactly as
they would during a deploy or a restart.

A sudden jump in `transit` for every caller of one service, with `handled`
unchanged, usually means the service was briefly away. If those callers
stopped waiting long before the answer came, see
[deadlines for queued calls](/blog/request-deadlines-queued-calls-nodejs/).

## Reading the numbers: a short guide

| The big number | Where the time went | What to look at |
|---|---|---|
| `handled` | Inside your method | The query, the outside call, a cache, batching |
| `waited` | In the service, before your method | `beforeCall` hooks, argument checks |
| `transit`, every caller, service busy | Waiting in the queue | More instances, CPU work moved off the request path |
| `transit`, every caller, service idle | The trip itself | Message size (`echoRequest: false`, compression), the broker's network |
| `transit`, one caller only | The caller's own process | Blocking work in the caller after it sends |
| `transit`, sudden and short-lived | A restart or a deploy | Deadlines, shutdown draining |

This doesn't replace tracing. A trace follows one request through every
service it touches; `callTiming()` explains one hop, cheaply, for every call.
They work well together: when a trace shows one slow hop,
these four numbers say which part of the hop it was. See
[distributed tracing across a message queue](/blog/distributed-tracing-nodejs-message-queue/)
for the other half.

## Questions worth asking first

**Is the clock on another machine a problem?** No. Each number subtracts two
readings of one machine's clock, so a skew between caller and service doesn't
move any of them.

**Does it add work to every call?** Each side adds a few timestamps to a
message it already sends, and `callTiming()` is a handful of subtractions.
What you do with the result, such as a log line or a metric, is the real cost,
which is why the example logs only the slow calls.

## FAQ

### How do I find out why a call between Node.js services is slow?

Split the call's time into parts before changing anything. With
`@imqueue/rpc` 3.10 or newer, call `callTiming(request, response)` in the
client's `afterCall` hook: it returns `total`, `handled` (inside the method),
`waited` (in the service before the method) and `transit` (the queue, the trip
and the caller). The largest of them tells you where to look.

### What is the difference between queue wait time and processing time?

Processing time is `handled`: the time your method ran. Queue wait time is
part of `transit`: the time the call sat in the queue before a service
instance took it. In our test, a CPU-busy service had 10 ms of processing and
190 ms of queue wait.

### Why is my service's method fast but the call slow?

Because the time is spent outside the method. In our measurements, a slow
`beforeCall` hook showed up as `waited`, and a busy service, a busy caller, a
large message and a restart all showed up as `transit`, with `handled`
unchanged.

### Does callTiming work if the client and the service clocks differ?

Yes. `total` is measured on the caller's clock and `handled` and `waited` on
the service's, so no number mixes the two clocks.

### How do I make large RPC replies smaller?

Set `echoRequest: false` on the service, from `@imqueue/rpc` 3.13. The reply
then carries only the caller and the method name instead of a copy of the
whole request. With a 4 MB argument it halved the median call time in our
test, from 19–20 ms to 10–11 ms.

## Reference

[`callTiming()`](/api/rpc/latest/rpc.calltiming/) ·
[`IMQCallTiming`](/api/rpc/latest/rpc.imqcalltiming/) ·
[`IMQClientOptions.afterCall`](/api/rpc/latest/rpc.imqclientoptions.aftercall/) ·
[`IMQServiceOptions.beforeCall`](/api/rpc/latest/rpc.imqserviceoptions.beforecall/) ·
[`IMQServiceOptions.wrapCall`](/api/rpc/latest/rpc.imqserviceoptions.wrapcall/) ·
[`IMQServiceOptions.echoRequest`](/api/rpc/latest/rpc.imqserviceoptions.echorequest/) ·
[`IMQRPCRequest.sentAt`](/api/rpc/latest/rpc.imqrpcrequest.sentat/) ·
[`IMQRPCResponse.timing`](/api/rpc/latest/rpc.imqrpcresponse.timing/) ·
[Scaling on queue depth](/blog/autoscaling-nodejs-services-on-queue-depth/) ·
[Distributed tracing across a message queue](/blog/distributed-tracing-nodejs-message-queue/) ·
[Deadlines for queued calls](/blog/request-deadlines-queued-calls-nodejs/)

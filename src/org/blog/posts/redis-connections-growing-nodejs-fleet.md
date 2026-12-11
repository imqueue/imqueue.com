---
layout: post.html
permalink: /blog/redis-connections-growing-nodejs-fleet/
templateEngineOverride: md
title: "How many Redis connections does a Node.js fleet open, and what do they cost?"
summary: "Every @imqueue process opens a few Redis connections and checks every few seconds that the fleet still has a watcher. That costs nothing at ten processes. At a few hundred, the checks alone can keep Redis busy while no work is being done. We counted every connection, measured what the checks cost as a fleet grows, and tried the three settings that cut it down: watcherPresence, watcher and readBatchSize."
description: "A measured guide to the Redis load of a growing @imqueue fleet: how many connections each Node.js process opens, why idle services read CLIENT LIST every few seconds, how the cost grows with fleet size, and how watcherPresence 'key', watcher false and readBatchSize reduce it, with their trade-offs."
keywords: "how many redis connections nodejs, redis client list slow, redis client list cpu, redis max number of clients reached, redis maxclients nodejs services, idle redis load microservices, redis blmpop batch read, imqueue watcher, imqueue watcherpresence, imqueue readbatchsize"
date: 2026-12-11
author: mykhailo-stadnyk
illustration: fleet-cost
topics: [performance, queue, resilience]
ogType: article
---

A fleet of thirty Node.js services sits idle on a Sunday. Nobody calls
anything, no jobs run, and Redis still sends out almost 5 MB every second.
Nothing is broken. That traffic is the fleet checking on itself, and at
thirty processes it is harmless. The trouble is that it does not grow in step
with the fleet. Double the number of processes and it roughly quadruples.

This post explains where that load comes from in an `@imqueue` fleet: which
connections each process opens, what the "watcher" is, and why every process
asks Redis for its full list of connected clients every few seconds. It
measures what that costs at different sizes. Then it covers the three
settings that reduce the cost, `watcherPresence`, `watcher` and
`readBatchSize`, and what you give up with each one.

**Everything below was measured** with `@imqueue/core` 3.12.1 and
`@imqueue/rpc` 3.14.1 on Node.js 26, against Redis 7.4 on the same machine.
Fleet-wide figures come from up to 60 real service processes running next to
up to 8,000 idle named connections. Those idle connections stand in for the
rest of a larger fleet. Timings were taken over 60-second windows and
repeated three times where they vary. The settings described here need
`@imqueue/core` 3.11 or newer.

## The short version

- **A process opens one shared writer connection.** On top of that it opens
  one reader per service it runs, and one reader per client it creates (or one
  in total with `singleQueue`). A client that subscribes to events adds one
  more. A whole prefix shares a single watcher connection.
- **Every process checks on the watcher every 5 seconds.** By default, that
  check reads Redis's whole client list, about 390 bytes per connection. More
  processes ask more often, and more connections make each answer bigger, so
  the cost grows with the square of the fleet's size.
- **Measured at 30 processes and 2,062 connections:** 373 client-list reads a
  minute and 283 MB sent per minute while doing no work. With
  `watcherPresence: 'key'` it drops to 13 reads and 9 MB a minute.
- **`watcher: false`** removes the check from a process completely. It suits
  short-lived scripts and processes that send no delayed messages, but at
  least one process on the prefix must keep the watcher on.
- **`readBatchSize`** takes several waiting messages in one read. Draining a
  backlog of 50,000 messages, a batch of 8 sent an eighth of the read commands
  and finished about six times sooner.

## What one process opens

Each connection gets a name that says whose it is and what it does, so Redis
can tell you what is connected. Here is what one service process with no
clients opens:

```text
imq:Orders:reader:pid:3697872:host:forge
imq:Orders:writer:pid:3697872:host:forge
imq:Orders:watcher:pid:3697872:host:forge
```

The **reader** waits for messages on the service's queue. The **writer** sends
everything: calls, replies, events. The **watcher** belongs to whichever
process holds the prefix's watcher role (more on that below), and only that
one process has it. A second instance of the same service opened just a reader
and a writer.

A process that runs a service and also calls other services shares one writer
between all of them. Each client gets its own reader for replies. These are
the counts we measured:

| A process that runs… | Readers | Writer | Events | Total |
|---|---|---|---|---|
| one service | 1 | 1 | 0 | 2 |
| a service and a client | 2 | 1 | 0 | 3 |
| two clients | 2 | 1 | 0 | 3 |
| two clients, `singleQueue` | 1 | 1 | 0 | 2 |
| two subscribed clients | 2 | 1 | 2 | 5 |

{.figures}

"Events" is the extra connection a client opens when it subscribes to a
service's events. On top of all of these, the broker holds one watcher
connection per prefix.

Two things follow from this. A typical process, one service calling two or
three others, holds three to five connections. A fleet of 500 such processes
therefore holds about 2,000 connections, before any other software that uses
the same Redis. You can count what your own fleet holds, by role, with one
command:

```bash
redis-cli client list | grep -oE ':(reader|writer|watcher|subscription):' | sort | uniq -c
```

`@imqueue/job` queues work the same way, but they use their own prefix
(`imq-job`) and their own watcher, and they don't take the three settings
described below.

## What the watcher is for

The watcher is one connection per prefix that looks after the work that
belongs to nobody in particular:

- **Delayed messages.** A call sent with `IMQDelay`, or any message sent with a
  delay, waits in a sorted set. The watcher is told when it falls due and moves
  it onto its queue.
- **Safe delivery.** When a worker dies holding a message, the watcher notices
  and puts the message back. ([How safe delivery works and what it
  costs](/blog/guaranteed-message-delivery-cost/).)
- **Clean-up.** `@imqueue/rpc` turns on a periodic sweep that removes reply
  queues left behind by clients that no longer exist.

Only one process holds the watcher at a time. Every other process keeps an eye
on it, so that if the holder dies, someone takes over. By default, keeping an
eye on it means asking Redis *who is connected right now*, which is the
`CLIENT LIST` command, and checking that a connection named `:watcher:` is
still in the answer. Every process does this every `watcherCheckDelay`, which
is 5 seconds by default. It is simple and it reacts fast. The cost is in the
size of the answer.

## What the checking costs

`CLIENT LIST` returns one line per connection, about 390 bytes each. Redis
builds the whole answer every time someone asks. We measured how the answer
and the time Redis spends building it grow:

| Connections | Answer | Redis CPU |
|---|---|---|
| 500 | 195 KB | 0.40 ms |
| 1,000 | 391 KB | 0.73 ms |
| 2,000 | 783 KB | 1.62 ms |
| 4,000 | 1.57 MB | 3.12 ms |
| 8,000 | 3.12 MB | 5.77 ms |

{.figures}

Each answer gets bigger as connections are added, and the number of askers
grows with the number of processes. To see what that adds up to, we ran 30
idle service processes next to 2,000 idle connections and watched Redis for a
minute:

| Per minute | Client lists | Sent | Redis CPU |
|---|---|---|---|
| default | 373 | 283 MB | 0.70 s |
| `'key'` presence | 13 | 9.1 MB | 0.24 s |
| watcher off | 0 | 0 | 0.16 s |

{.figures}

At this size even the default is affordable: about 1% of one CPU core, and
roughly 5 MB/s of mostly local traffic. But both inputs grow together. The
table below is not a measurement. It is arithmetic from the measured
per-connection figures above, assuming four connections per process and the
default 5-second check:

| Processes | Connections | Lists/s | Sent/s | Redis CPU |
|---|---|---|---|---|
| 50 | 200 | 10 | 0.8 MB | &lt;1% |
| 250 | 1,000 | 50 | 20 MB | ~4% |
| 500 | 2,000 | 100 | 78 MB | ~16% |
| 1,000 | 4,000 | 200 | 313 MB | ~60% |

{.figures}

Redis runs commands on one main thread, so at a thousand processes more than
half of that thread goes to idle checks. Every real command waits behind them.

**Start-up is the sharp edge.** When a whole fleet restarts at once, during a
deploy, after a node fails, or when a new broker joins, every process asks in
the same second. We started 60 processes at once next to 2,000 connections:
Redis answered 64 client lists and sent 50 MB within about half a second. At
500 processes that would be around 390 MB queued in Redis's output buffers at
once. Output buffers count towards `maxmemory`, and a Redis past `maxmemory`
refuses writes.

## Setting 1: `watcherPresence: 'key'`

This is the setting for a large fleet. Instead of reading the client list,
the watcher keeps a lock key with an expiry and renews it on every check.
Every other process checks it with a single `PTTL`, which is about 1.5
microseconds of Redis time, the same at any fleet size. Safe-delivery workers
do the same with a small "still alive" key of their own.

Both services and clients take it as an ordinary option, because their options
extend the queue options:

```typescript
// services and clients take the same queue options
const queueOptions = { watcherPresence: 'key' as const };

const service = new OrdersService(queueOptions, 'Orders');
const billing = new BillingClient(queueOptions);
```

Measured on the 30-process fleet, client-list reads went from 373 a minute to
13, and traffic from 283 MB to 9.1 MB. The 13 that remain are the clean-up
sweep, which still needs the list. In this mode only the watcher's holder runs
it, once per check. On start-up, the 60-process restart sent one client list
instead of 64 (2.5 MB instead of 50 MB).

Two things change, and both are worth knowing before you switch:

**A dead worker's message takes a little longer to come back.** We killed a
worker with `kill -9` in the middle of a call under safe delivery. The second
instance finished the call 9.0 s after the kill in the default mode, and
14.0 s after it with `'key'`, in all three runs. The key-based check waits for
the dead worker's alive key to expire instead of seeing its connection
disappear.

**A frozen worker can be mistaken for a dead one.** If a worker blocks its
event loop for longer than about two check periods, it can't renew its alive
key, so its message is handed to someone else while it is still working on
it. With the default 5-second check, a handler that froze the process for 8,
9.5 or 11 seconds still ran once, and one that froze it for 15 seconds ran
twice. In the default mode, 15 seconds still ran once. Setting
`watcherCheckDelay: 10000` made the 15-second freeze run once again.
Delivery is at-least-once in every mode, so handlers should already be safe to
run twice. If yours do heavy synchronous work, give `watcherCheckDelay` room
for it.

Processes in both modes, and older versions, can share a prefix, so you can
move a fleet over one service at a time.

## Setting 2: `watcher: false`

This setting takes a process out of the watcher's business completely. It
never asks who is connected, never holds the watcher and runs no checks. That
suits processes that come and go: a migration script, a cron task, a CLI
command, a serverless function. Each of those would otherwise read the client
list once on every start, just to send one message and exit.

The catch is that delayed messages and safe delivery still need *some* process
on the prefix with the watcher on. We sent a call delayed by 2 seconds to a
service in three setups:

| Who keeps the watcher | 2 s delayed call |
|---|---|
| every process (defaults) | answered in 2,010 ms |
| one other process; caller and service off | answered in 2,066 ms |
| nobody | never arrived |

{.figures}

In the last setup the caller gave up at its 10 s `callTimeout`, and nothing
reported an error. The delayed call waited in Redis and nobody moved it. Keep
the watcher on in your long-running services, and turn it off only in
processes that come and go.

## Setting 3: `readBatchSize`

The settings above cut idle load. This one cuts the load while messages are
flowing. By default a reader takes one message per round trip. With
`readBatchSize: n`, when several messages are waiting, the reader takes up to
`n` of them in one read (Redis's `BLMPOP`, which needs Redis 7.0). When the
queue is empty it still waits as before, and when only one message is waiting
it still takes one.

We filled a queue with 50,000 small messages and drained it with one
consumer:

| Batch | Reads | Drained in | Per second |
|---|---|---|---|
| 1 (default) | 50,000 | 1.52–1.68 s | 30–33k |
| 4 | 12,500 | 0.48–0.50 s | 101–105k |
| 8 | 6,250 | 0.23–0.29 s | 174–214k |
| 32 | 1,563 | 0.11–0.17 s | 290–437k |

{.figures}

That was on one machine, where a round trip takes a few microseconds. Across
a network each saved round trip is worth more. The handler here did nothing,
so with real work the gain shows up mainly in how many commands Redis runs,
not in how fast the work gets done.

The limits come straight from how it works:

- **It is ignored under safe delivery**, which takes one message at a time on
  purpose.
- **A crash loses the whole batch in hand.** Without safe delivery a crash
  already loses the message being handled. With a batch, up to `n` handlers
  can be running at once.
- **One reader can take a burst that others could have shared.** On a queue
  several instances read, keep `n` small, 4 to 8. On a queue only one process
  reads, such as a client's reply queue, it can be larger.

## When Redis runs out of connections

Redis accepts 10,000 connections by default (`maxclients`), and a managed
Redis may set its own, lower limit. When the limit is reached, Redis refuses
the next connection. We set `maxclients` so that a starting service could open
only some of its connections. Its `start()` rejected with `Connection is
closed`, and a service that doesn't catch that exits. The service's log does
not mention the limit. Redis does: the `rejected_connections` counter in
`INFO stats` went up by one.

Count before you hit it: processes × connections per process, from the table
at the top, plus everything else that uses the same Redis. Then leave room for
a rolling deploy, when the old and new copies of a service are connected at
the same time. `singleQueue: true` on clients is the cheapest saving,
because it folds every client reader in a process into one.

## A checklist for a growing fleet

1. **Count.** Run the one-liner above. Multiply by the number of processes you
   expect a year from now.
2. **Under about a hundred processes, leave the defaults.** The checks cost
   under a percent of Redis, and the default mode brings a dead worker's
   messages back fastest.
3. **Past that, switch long-running services and clients to
   `watcherPresence: 'key'`.** Raise `watcherCheckDelay` if a handler can hold
   the event loop for more than a few seconds.
4. **Set `watcher: false` on processes that come and go**, and make sure at
   least one long-running process on the prefix keeps the watcher.
5. **Set `readBatchSize` to 4–8 on busy queues without safe delivery**, and
   higher on reply queues only one process reads.
6. **Watch `rejected_connections` and `connected_clients`** next to queue
   depth, and alert well before `maxclients`.

## FAQ

### How many Redis connections does a Node.js service open with @imqueue?

One writer per process, shared by everything in it, plus one reader per
service and one reader per client (or one in total with `singleQueue`). A
client that subscribes to events adds one more, and the prefix shares one
watcher connection. A service that calls two others holds three to five.

### Why does Redis show CLIENT LIST so often when my services are idle?

By default every `@imqueue` process checks every 5 seconds that the prefix
still has a watcher, by reading the client list. With 30 processes and 2,000
connections that was 373 reads and 283 MB a minute. `watcherPresence: 'key'`
replaces the check with one `PTTL` on a lock key.

### Is CLIENT LIST expensive in Redis?

It gets more expensive as connections grow. We measured about 390 bytes of
answer and about 0.75 microseconds of Redis CPU per connection: 0.73 ms at
1,000 connections and 5.77 ms at 8,000. One call is cheap. The cost comes from
many processes calling it repeatedly.

### What does "ERR max number of clients reached" mean for my services?

Redis has reached `maxclients` and refuses new connections. A starting
`@imqueue` service whose connection is refused fails in `start()` with
`Connection is closed`. Check `rejected_connections` in Redis's `INFO stats`
to confirm the cause.

### Can I turn the watcher off everywhere?

Only if nothing on the prefix uses delayed messages or safe delivery. In our
test, a 2-second delayed call to a fleet with the watcher off everywhere was
never delivered. With one process keeping the watcher, it arrived after
2,066 ms.

## Reference

[`IMQOptions.watcherPresence`](/api/core/latest/core.imqoptions.watcherpresence/) ·
[`IMQOptions.watcher`](/api/core/latest/core.imqoptions.watcher/) ·
[`IMQOptions.watcherCheckDelay`](/api/core/latest/core.imqoptions.watchercheckdelay/) ·
[`IMQOptions.readBatchSize`](/api/core/latest/core.imqoptions.readbatchsize/) ·
[`IMQOptions.cleanup`](/api/core/latest/core.imqoptions.cleanup/) ·
[`IMQClientOptions.singleQueue`](/api/rpc/latest/rpc.imqclientoptions.singlequeue/) ·
[`IMQDelay`](/api/rpc/latest/rpc.imqdelay/) ·
[Who can read your queue: Redis ACLs](/blog/redis-acl-least-privilege-nodejs/) ·
[What guaranteed delivery costs](/blog/guaranteed-message-delivery-cost/) ·
[Scaling on queue depth](/blog/autoscaling-nodejs-services-on-queue-depth/)

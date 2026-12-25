#!/usr/bin/env node
// Older sessions still invoke this path. Drain the event without inspecting it.
process.stdin.resume();
process.stdout.write('{}');

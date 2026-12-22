---
name: write-tests
description: Write automated tests that catch real bugs, in the project's own framework. Use when asked to add or improve tests, cover a change, or lock in a bug fix.
---

A test is worth having if it fails when the code is wrong, and only then.

## 1. Follow the project

Find the existing tests (`*.test.*`, `*_test.*`, `test_*.py`, `tests/`), the framework and the command that runs one file.
Open the test nearest to your code and use its layout, helpers and names. If there are none, use what the platform brings
(`node --test`, `unittest`, `cargo test`, `go test`) before adding a dependency.

## 2. Choose the cases

Read the code and list its branches, then test behaviour a caller can see, not how it is done inside:

- the normal case, with a realistic value;
- the edges: empty, one, many; zero, negative, the largest; first and last; exactly at each limit and one past it;
- bad input: missing, wrong type, malformed. Check which error, not just that there is one;
- what can go wrong outside: a file that is not there, a request that fails or times out;
- repeated or out of order: called twice, cancelled halfway, two at once.

A few cases that each fail for their own reason beat twenty of the same kind. Leave out what the language or a library
already guarantees.

## 3. Write them

- One behaviour per test, and the name says which: "returns an empty list when the folder does not exist".
- Set up, act, check, with the values visible in the test. Write the expected result by hand: computing it the way the code
  does proves nothing.
- Use the real code. Replace only what is slow, random or outside the process (network, clock, paid services), never the
  thing being tested.
- No dependence on order, on the machine or on time: a temporary folder per test, a fixed clock and seed, no sleeps (wait
  for the condition).

## 4. See each one fail

A test that has never failed may be checking nothing. Break the code on purpose (flip the condition, return early), run the
test, see it fail for the reason you expect, and put the code back. For a bug fix, run it against the old code.

If a new test fails on code you did not break, you may have found a bug. Work out which of the two is right. Never change the
expected value just to get it to pass, and never weaken or delete an existing test without saying so.

## 5. Run everything

The new tests, then the whole suite. For anything with timing or concurrency, run it ten times.

## Report

What is covered now (the cases, in a line each), any bug the tests found, what you left out and why, and the command with
its result.

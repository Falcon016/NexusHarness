---
name: build-feature
description: Take a large piece of work (a new app, a big feature, a change across many files) from request to checked result, in working slices. Use when a task will take more than a handful of steps.
---

Large tasks fail in the same few ways: parts of the request are forgotten, everything is written before anything has run,
and the last tenth is declared done without a look. This order prevents that.

## 1. What was asked

- List every separate thing the request asks for, in the user's own words, the small ones too ("dark by default",
  "works on a phone"). This list decides when you are done; nothing else goes on it.
- For each, how you will see that it works: a command and its output, a test, something visible on the page.
- An assumption that would be expensive to get wrong: ask now, all questions at once. Otherwise choose, and say so in the
  report.

## 2. What is there

Find the nearest thing the project already does and read it from end to end (entry point, logic, data, test). New code
follows its structure, names and libraries. Note the commands that run, test and check the project, and run them once: what
fails now is not your doing, and you need to know it.

## 3. Slices

Put the work on the task list as slices. Each one leaves the project running and can be checked by itself.

1. The thinnest version that goes all the way through (a page that loads and shows one real item; a command that handles
   one input). It proves that the pieces fit.
2. Then whatever is most uncertain (an unknown API, performance, a hard algorithm), while changing course is still cheap.
3. Then the rest, one item of the request at a time. Polish comes last.

## 4. For each slice

1. Say what will be different when it works.
2. Write it. Keep files to one purpose and under about 300 lines: you will read and edit them many times.
3. Run it and check it the way you decided. Something broken is fixed now; the next slice would only hide it.
4. Mark it completed and go on.

If the same thing fails twice, stop changing code: load the `debugging` skill and find the cause.

In a long session older messages get summarised. What must survive (a decision and its reason, a limit you discovered)
belongs in the code as a comment, or in an item on the task list.

## 5. Finish

- Go through the list from step 1, item by item, and check each on the finished result, not from memory of having
  written it.
- Run all the project's checks. Remove debug output, unused code and files you made only for yourself.
- Look at the whole change once (`git diff`) as a reviewer would.

## Report

The result in a sentence, then the list from step 1 with how each item was checked, how to run it, the choices you made
for the user, and anything not done.

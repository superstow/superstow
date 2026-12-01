# Testing

How to add, change and review tests in this repo. The suite is a cost: every test is code someone has to read, keep green and update when behaviour changes on purpose. A test earns its place by catching a regression that nothing else would.

## Test the invariant, not the incident

An **invariant** is a rule the code must always keep ("a note held private stays on key 0 through any move"). An **incident** is one way it was once broken ("a Restore into a shared folder raised it"). Tests are organised around invariants.

- A bug fix still starts **red**: show the failure before fixing it. Make it red by extending the test that owns the invariant: add a row to its table, or an assertion to its scenario. Write a new `it` only when no existing test names that invariant.
- When one invariant is checked across several operations or states, write it once as a table (`it.each` in TypeScript, a loop over a case array in Rust). Each incident becomes a row, not a block.
- Name tests by the behaviour they protect, in plain words. Tracker, spec or finding numbers in names mean nothing to a reader of the repo; put the reference in the commit message if it matters.

## One seam per behaviour

Test each behaviour once, at the highest **seam** that can show it, and nowhere else:

| Behaviour | Seam |
| --- | --- |
| Transport, sealing, keys, sync | The fake server in `apps/shell/tests/support/fake-transport` |
| What a person sees and does in the UI | The rendered component, queried by role and accessible name |
| Parsers, serialisers, pure helpers | The function directly |
| Server routes, storage, crypto | Rust integration tests in the crate's `tests/` |

If a component test already proves a transport rule end to end, the transport file does not repeat it, and the reverse.

## What a test asserts

- **Behaviour, not wording.** Find elements by role and accessible name; assert a short fragment of copy only when the meaning lives in it. Pin full sentences only when the wording is the contract: legal text, prices, and claims about what the encryption protects.
- **Copy and marketing changes need no new test.** Update an existing assertion if it breaks; do not add one to record the new sentence.
- **Layout and styling are checked in a browser**, not in jsdom, which has no layout engine. Look at the change in the dev server (both themes, phone width) and say so in the commit body. Reading a stylesheet with a regex to prove one rule exists is a **change-detector**: it fails on every refactor and passes when the layout is still broken. Stylesheet scans are fine when they guard a whole class of mistake across the codebase (contrast, inert utilities).
- Assert outcomes a person or a caller could observe. Private call counts, internal state and mock call order are change-detectors unless the call itself is the behaviour (a request that must not be sent).

## Shared setup

When the same setup or action appears in three tests, move it into a helper beside them or into `apps/shell/tests/support`. Long tests made of repeated setup hide which line is the actual check.

## Sizing a change

- When you touch a test file, merge or delete the tests your change makes redundant, and name each removed test in the commit body with what now covers it.
- If a diff adds more test lines than twice its source lines, justify it in the commit body or cut it back. A six-line copy change does not need a twenty-six-line test.

## Reviewing tests

A reviewer checks tests against this file as well as for correctness. Flag as findings:

- a new `it` that should have been a row or an assertion in an existing test;
- the same behaviour tested at two seams;
- change-detectors, and copy pinned verbatim outside the contracts listed above;
- a finding, tracker or spec number in a test name.

A confirmed review finding is fixed with a test only when it is behaviour a person or caller could hit. A combination the reviewer reasoned about but nobody can reach is noted in the review, not encoded in the suite.

# FieldEquateTest — which field equate a control's USE(variable) declares

Issue #455. A control declared with `USE(Order)` gets the field equate `?Order` with no `?Name` written anywhere. The Language Reference pages *Field Equate Labels* and *USE* give the rules, but they are loose on some shapes and wrong on one. This project asks the compiler.

`run.js` builds one small program per case, with MSBuild and the Clarion targets, one at a time, and writes the results table:

```
node test-programs/FieldEquateTest/run.js --clarion=<Clarion install root> [--only=REPORT,subscript]
```

Each case declares a WINDOW, APPLICATION or REPORT and then reads one equate in code (`Fld = ?Name`). The equate exists when that compiles. Two cases check the harness itself: `?Order` from `USE(Order)` must build, and an equate nothing declares must fail (`Unknown identifier: ?NOSUCH`). Every case also carries what the extension's index does; a result that differs is printed as `MISMATCH` and the run exits 1. A run is 36 builds, about a minute.

Results: [Clarion 10](results-10.md) (10.0.12567) and [Clarion 12](results-12.md) (12.0.14204) — identical.

## What the compiler says

- **The derivation rules are as the help gives them.** `USE(Totals[2])` declares `?Totals_2`, `USE(Grid[1,2])` declares `?Grid_1_2`, `USE(CUS:Name)` declares `?CUS:Name`, `USE(Cust.Name)` declares `?Cust:Name` and `USE(Cust.Addr.City)` declares `?Cust:Addr:City`. A field number in the second parameter changes nothing.
- **A third parameter names the equate, and the variable then derives nothing.** With `USE(E2,,?Second)`, `?Second` builds and `?E2` is `Unknown identifier`.
- **A duplicate is not discarded: the later control holds the equate.** The help says two controls with the same USE variable in one WINDOW or APPLICATION lose the equate for both, "making it impossible to reference any of these controls". The compiler builds a reference to it and warns `Label duplicated, second used: ?TWICE` on the second control. Three controls give the warning twice. The comparison ignores case.
- **The same holds in a REPORT**, which the help's rule does not mention, and **across a TOOLBAR and the body of its APPLICATION**.
- **The same holds between a derived equate and one written out.** `USE(Mark)` beside `USE(?Mark)`, in either order, and `USE(?Mark)` written twice, all build with the same warning on the later line.
- **`USE(E2)` beside `USE(E2,,?Number2:E2)`** builds with no warning in either order: `?E2` is the plain control's and `?Number2:E2` the other's. This is the *USE* page's own example.
- **A subscript must be a constant.** `USE(Totals[Idx])` does not compile: `Indices must be constant`. Any constant will do: on a `DIM(3)` array, `USE(Totals[0])` declares `?Totals_0` and `USE(Totals[9])` declares `?Totals_9`, with no error or warning.
- **The parentheses may span lines.** `USE(Order, |` continued by `100)`, and `USE( |` continued by `Order)`, both declare `?Order`, and so does the first with a `!` comment after the `|`.
- **Case does not matter.** `?order` reads the equate of `USE(ORDER)`.

The extension's index (`server/src/utils/UseFieldEquate.ts` and `DocumentStructure.linkUsesPass`) follows these results.

## Traps

- One build at a time. Parallel builds collide in the linker and fail cases at random.
- A clean exit is not a clean build: the duplicate cases build, and only the warning says which control holds the name. The table marks them.
- Sources must be CRLF; with LF the compiler reads the whole file as one line.
- Run it with Node directly or from PowerShell, not through Git Bash, which rewrites `/t:build`.

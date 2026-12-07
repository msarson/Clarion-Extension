# OneLineEndTest — a structure that opens and closes on one line

Issues #916, #917 and #918, following #915. The two source scanners in `server/src/utils/StructureDeclarationIndexer.ts` (`scanSourceForProcedures`, `scanSourceForDeclarations`) count how many structures a structure header closes on its own line (`sameLineCloses`): one for each terminator, a period or the word END, in the run that ends the line. This project asks the compiler what it counts for the same lines.

`run.js` builds one small program per case with MSBuild and the Clarion targets, one at a time, and prints what built against what it expects (exit 0 when every case matches):

```
node test-programs/OneLineEndTest/run.js --clarion=<Clarion install root>
```

One hundred and nineteen builds, about six minutes (`--only=<regex>` runs the cases whose name matches). Run on Clarion 10 (10.0.12567) and the Clarion 12 beta (12.0.14204): every case gives the same result on both.

Each case puts a method and a procedure after the line it asks about, so a structure left open, or closed too early, breaks the build. Most cases come with a twin that must fail (the class END left out, or one END too many), which is what shows how many structures the line closed.

## What the compiler says

- **`Inner GROUP(PointType) END` inside a CLASS closes the GROUP and only the GROUP.** The method after it is still a member and the class needs its own END. Without the class END the build fails (`Expected: <ID> <LINEBREAK> ; END INCLUDE OMIT SECTION COMPILE PRAGMA GROUP` at the first line after the class), and with one END too many it fails too (`Expected: <ID> <LINEBREAK> ; CODE INCLUDE OMIT SECTION COMPILE PRAGMA GROUP ITEMIZE MAP`).
- **The spelling does not matter:** `end` in lower case, after other attributes (`,PRE(Inn) end`), after a semicolon (`GROUP(PointType);END`), with no space (`GROUP(PointType)END`), before a comment (`END ! note`) and after a string that holds the word (`,NAME('END') END`) all close the GROUP once.
- **`Holder CLASS,TYPE END` and `Holder CLASS(Base),TYPE END` are complete classes**, and an instance of one can be declared on the next line. **`IRunner INTERFACE END` is a complete interface**, and a class declared after it can implement it. One more END after either is refused.
- **END in a comment closes nothing** (`Inner GROUP(PointType) ! END` needs its own END), **and neither does END or a period that ends a string** (`Inner GROUP,NAME('x END')`, `Inner GROUP,NAME('x.')`).
- **`END.` is two terminators.** After a one-line header inside a class, `Inner GROUP(PointType) END.` closes the GROUP and the class: it builds as the last member of a class that has no END of its own, and it is refused when a method and the class END follow it. `END END` and `. END` do the same, as `..` does. At the top level, where there is only one structure to close, `Holder CLASS,TYPE END.` and `IRunner INTERFACE END.` are refused.
- **Every terminator in the run counts, however many.** `Inner GROUP(PointType) END END.` inside a GROUP inside a class closes all three: it builds as the last line of a class that has no END of its own, it is refused when the class END follows, and with one terminator fewer (`END END`) the class is left open.
- **A semicolon between or after the terminators changes nothing.** `END;END`, `END;.`, `.;END`, `.;.` and `END;;END` each close two, and `END;` and `.;` close one.
- **`.END` with no space is not two terminators.** `Inner GROUP(PointType).END` is refused on its own line (`Expected: <ID> <LINEBREAK> , ;`). `END.` and `. END` are fine.
- **A QUEUE is not a legal member of a CLASS**, on one line or several (`Not valid inside structure`). `Items QUEUE(ItemType) END` is fine in a procedure's data section.

## A member line that also closes (#918)

The same run of terminators after a member, a field or a prototype, instead of after a header. The compiler counts it the same way: one close for each terminator.

- **`X LONG END` as the last field of a GROUP inside a class closes the GROUP and only the GROUP.** The method after it is still a member and the class needs its own END; without it the build fails, and with the GROUP's own END after the line there is one END too many. `X LONG end ! note` does the same.
- **`Run PROCEDURE() END` as the last prototype of a class closes the class**, and so does `Run PROCEDURE(),VIRTUAL END`, as `Run PROCEDURE().` does. A class END after it is refused. `Z LONG END` as the last field of a class closes it too, `Work PROCEDURE() END` closes an INTERFACE, and `Y LONG;END` closes a GROUP at the top level; one more END after either is refused.
- **`X LONG;END` and `X LONG.;` close one.**
- **`X LONG END.` and `X LONG END END` close two**: the GROUP and the class around it. Each builds as the last line of a class that has no END of its own and is refused when a method and the class END follow.
- **`X LONG.END` with no space is refused**, as it is after a header (`Expected: <ID> <LINEBREAK> ( , ;`).
- **END in a comment or in a string closes nothing** on a member line either: after `X LONG ! END` or `X LONG,NAME('END')` the GROUP needs its own END.
- **A header continued with `|` is closed by the terminators that end its last line.** `Inner GROUP(PointType), |` then `PRE(Inn) END` closes the GROUP, `PRE(Inn).` does the same, and `PRE(Inn) END.` closes the GROUP and the class. A continuation line with no terminator leaves the GROUP open. A field continued with `|` is the same: `X LONG, |` then `NAME('x') END` closes the GROUP.

| the member or continuation line ends with | compiler closes | scanners, before #918 | scanners, since #918 |
|---|---|---|---|
| `.` | 1 | 1 | 1 |
| `END` | 1 | 0 | 1 |
| `;END` | 1 | 0 | 1 |
| `.;` | 1 | 0 | 1 |
| `END.` | 2 | 1 | 2 |
| `END END` | 2 | 0 | 2 |
| `PRE(Inn) END` on a continuation line | 1 | 0 | 1 |
| `PRE(Inn).` on a continuation line | 1 | 1 | 1 |
| `PRE(Inn) END.` on a continuation line | 2 | 1 | 2 |

Before #918 a member line counted the periods that end it and nothing else, and a continuation line is read as a member line. So the structure a member line closed with END stayed open in both scanners. A member line now goes through `sameLineCloses` as a header does.

`.END` with no space, which the compiler refuses after a header and after a field, closes nothing in the scanners since #918 (it counted two after #917). END is a terminator only as a word of its own: glued to a period, a colon or a word character it is the end of a name (`SELF.End`, `Loc:End`), which a line of code can end in.

## A JOIN in a VIEW (#918)

A JOIN has no label, and it is a structure of its own.

- **A JOIN's END closes the JOIN and not the VIEW**, on the JOIN line or on a later one. `JOIN(CUS:CUSKey, ORD:CusID) END`, `JOIN(...).`, `JOIN(...),INNER END` and `JOIN(...);PROJECT(CUS:Name);END` each need the VIEW END after them, and one more END is refused. A JOIN with no END of its own takes the VIEW's (`Expected: JOIN`, `Expected a PROJECT statement` on the line after).
- **The run counts as everywhere else.** `JOIN(...) END END` and `JOIN(...) END.` close the JOIN and the VIEW. Inside a JOIN, `PROJECT(CUS:Name) END` closes the JOIN; in a VIEW with no JOIN, `PROJECT(ORD:CusID) END` closes the VIEW.
- **JOINs nest, one END each.** A nested `JOIN(REG:REGKey, CUS:RegionID) END` closes the inner JOIN only, `END END` both JOINs, `END END.` both and the VIEW.
- **A VIEW is refused inside every structure the scanners keep on their stack.** Tried, and refused on both compilers: a VIEW declared inside a CLASS, a GROUP, a QUEUE and a FILE's RECORD (`Not valid inside structure`), an INTERFACE (`Fields are not allowed in INTERFACE declaration`), a FILE before its RECORD (`Expected: <ID> RECORD`) and another VIEW (`Expected: JOIN`). Those seven are all the scanners push (CLASS, INTERFACE, QUEUE, GROUP, RECORD, FILE, VIEW), so for them a VIEW is always the outermost structure. No other container was tried.

The scanners do not put a JOIN on their stack, so a JOIN's END takes the VIEW off it, and the VIEW's own END then finds nothing to take. Since a VIEW is never inside another structure on that stack, the stack is empty once the VIEW is done either way, and what follows the VIEW is read the same. The tests pin that for each of the shapes above.

## What the scanners count on a header line

| the line ends with | compiler closes | scanners, before #917 | scanners, since #917 |
|---|---|---|---|
| `END` | 1 | 1 | 1 |
| `.` | 1 | 1 | 1 |
| `..` | 2 | 2 | 2 |
| `;END` | 1 | 1 | 1 |
| `END.` | 2 | 1 | 2 |
| `END END` | 2 | 1 | 2 |
| `. END` | 2 | 1 | 2 |
| `END END.` | 3 | 2 | 3 |
| `END;END`, `END;.`, `.;END` | 2 | 1 | 2 |
| `.;.` | 2 | 1 | 2 |
| `END;` | 1 | 0 | 1 |
| `.;` | 1 | 0 | 1 |

Before #917 `sameLineCloses` counted trailing periods, and END only as the last word of the line. With one of the mixed forms as the last member of a class, the class stayed open in both scanners, as it did for the plain END form before #915. It now counts each terminator in the run that ends the line, with spaces and semicolons between them, and nothing before that run. `.END`, which the compiler refuses, it counted as two until #918 and counts as none since.

## Traps

- One build at a time, and one directory per case: parallel builds collide in the linker, and a reused project returns stale object files.
- Sources must be CRLF; with LF the compiler reads the whole file as one line.
- Run it with Node directly or from PowerShell, not through Git Bash, which rewrites `/t:build`.
- Controls that must fail are included: without them a harness that never fails would prove nothing.
- `--keep` leaves the generated programs in the temp folder it prints.

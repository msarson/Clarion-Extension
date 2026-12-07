# OneLineEndTest — a structure that opens and closes on one line

Issues #916 and #917, following #915. The two source scanners in `server/src/utils/StructureDeclarationIndexer.ts` (`scanSourceForProcedures`, `scanSourceForDeclarations`) count how many structures a structure header closes on its own line (`sameLineCloses`): one for each terminator, a period or the word END, in the run that ends the line. This project asks the compiler what it counts for the same lines.

`run.js` builds one small program per case with MSBuild and the Clarion targets, one at a time, and prints what built against what it expects (exit 0 when every case matches):

```
node test-programs/OneLineEndTest/run.js --clarion=<Clarion install root>
```

Fifty-one builds, about two and a half minutes. Run on Clarion 10 (10.0.12567) and the Clarion 12 beta (12.0.14204): every case gives the same result on both.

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

## What the scanners count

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

Before #917 `sameLineCloses` counted trailing periods, and END only as the last word of the line. With one of the mixed forms as the last member of a class, the class stayed open in both scanners, as it did for the plain END form before #915. It now counts each terminator in the run that ends the line, with spaces and semicolons between them, and nothing before that run. The one form it reads differently from the compiler is `.END`, which it counts as two and the compiler refuses.

## Traps

- One build at a time, and one directory per case: parallel builds collide in the linker, and a reused project returns stale object files.
- Sources must be CRLF; with LF the compiler reads the whole file as one line.
- Run it with Node directly or from PowerShell, not through Git Bash, which rewrites `/t:build`.
- Controls that must fail are included: without them a harness that never fails would prove nothing.
- `--keep` leaves the generated programs in the temp folder it prints.

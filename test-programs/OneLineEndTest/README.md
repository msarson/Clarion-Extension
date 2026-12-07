# OneLineEndTest — a structure that opens and closes on one line

Issues #916, #917, #918, #919, #920 and #921, following #915. The two source scanners in `server/src/utils/StructureDeclarationIndexer.ts` (`scanSourceForProcedures`, `scanSourceForDeclarations`) count how many structures a structure header closes on its own line (`sameLineCloses`): one for each terminator, a period or the word END, in the run that ends the line. This project asks the compiler what it counts for the same lines.

`run.js` builds one small program per case with MSBuild and the Clarion targets, one at a time, and prints what built against what it expects (exit 0 when every case matches):

```
node test-programs/OneLineEndTest/run.js --clarion=<Clarion install root>
```

Two hundred and seventy-six builds, about fourteen minutes (`--only=<regex>` runs the cases whose name matches). Run on Clarion 10 (10.0.12567) and the Clarion 12 beta (12.0.14204): every case gives the same result on both.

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

## A prototype that also closes its MAP or MODULE (#919)

The same run of terminators after a prototype in a MAP or in a MODULE, and after the MODULE and MAP headers themselves. The compiler counts it as it does everywhere else: one close for each terminator. A MODULE case has a second source file, `helpers.clw`, which the MODULE names and the project compiles.

- **`Helper PROCEDURE(LONG pValue) END` as the last prototype of a MODULE closes the MODULE and only the MODULE.** The prototype after it belongs to the MAP, and the MAP needs its own END: without it the build fails (`Expected: <ID> <LINEBREAK> ; END INCLUDE OMIT SECTION COMPILE PRAGMA MODULE` at the first line after the MAP), and with the MODULE's own END after the line there is one END too many. `PROCEDURE(LONG pValue).`, `PROCEDURE(LONG pValue);END` and `PROCEDURE(LONG pValue),LONG,PROC END` do the same.
- **`END END` and `END.` after the last prototype of a MODULE close the MODULE and the MAP.** Each builds as the last line of a MAP that has no END of its own and is refused when the MAP END follows.
- **In a MAP with no MODULE the prototype's END closes the MAP.** `Helper PROCEDURE(LONG pValue) END`, `PROCEDURE(LONG pValue).` and `PROCEDURE(LONG pValue);END` each build as the last line of a MAP with no END, and a MAP END after one is refused. `END END` and `END.` there are one terminator too many, and refused.
- **The prototype with no PROCEDURE keyword is the same**: `Helper(LONG),LONG END` closes its MODULE, or its MAP when there is no MODULE, `Helper(LONG),LONG.` does too, and `Helper(LONG),LONG END END` closes the MODULE and the MAP.
- **Where a prototype starts decides which form it may take.** The form with no PROCEDURE keyword must be indented: at column 0 it is refused. The form with the keyword must start at column 0: indented, it is refused (`Expected: <ID> <LINEBREAK> ( , * ;`).
- **A prototype continued with `|` is closed by the terminators that end its last line**: `Helper PROCEDURE(LONG pValue), |` then `LONG,PROC END` closes the MODULE.
- **`.END` with no space is refused** after a prototype, as it is after a header and after a field.
- **END in a comment or in a string closes nothing.** After `Helper PROCEDURE(LONG pValue) ! END` or `PROCEDURE(LONG pValue),NAME('END')` the MAP or MODULE needs its own END, and `,NAME('END') END` closes once.
- **`MODULE('helpers.clw') END` is a complete MODULE**, and so is `MODULE('helpers.clw').`. The prototype after it belongs to the MAP, which needs its own END. `MODULE('helpers.clw') END END` closes the MODULE and the MAP. `MODULE('helpers.clw');Helper(LONG);END` on one line is a MODULE with one prototype.
- **`MAP END` and `MAP.` are complete MAPs**, and so is `MAP;Local();END`. One more END after any of them is refused, and so is `MAP END.`.
- **On a line of their own the terminators count the same way**: `END END`, `END.` and `..` after the last prototype of a MODULE close the MODULE and the MAP.

`scanSourceForProcedures` tracks MAP and MODULE with a depth counter of its own, not with the structure stack. What it takes off that counter:

| the line | compiler closes | scanner, before #919 | scanner, since #919 |
|---|---|---|---|
| `END` or `.` on a line of its own | 1 | 1 | 1 |
| `END END`, `END.` on a line of their own | 2 | 1 | 2 |
| `..` on a line of its own | 2 | 0 | 2 |
| a prototype ending in `END`, `.` or `;END` | 1 | 0 | 1 |
| a prototype ending in `END END` or `END.` | 2 | 0 | 2 |
| a continuation line of a prototype ending in `END` | 1 | 0 | 1 |
| a prototype ending in `! END` or `NAME('END')` | 0 | 0 | 0 |
| `MODULE('x') END`, `MODULE('x').` (opens one) | 1 | 0 | 1 |
| `MODULE('x') END END` (opens one) | 2 | 0 | 2 |
| `MAP END`, `MAP.`, `MAP;Local();END` | opens one, closes it | not read as a MAP | not read as a MAP |

Before #919 the counter went down only on a line that starts with END or is a single period. A MAP or MODULE closed by any other line stayed open in the scanner until the next line of code that starts with END, the END of an IF, LOOP or CASE. Until then the implementations-only scan dropped every procedure body as a prototype, the default scan read each indented `Name(...)` statement as a prototype, and a class declared after the MAP lost its END to the counter and stayed open. A line read inside a MAP or MODULE now goes through `sameLineCloses`, as a header and a member line do.

**An OMIT block inside a MAP.** The compiler does not read the lines of an unconditional `OMIT('***')` block: with a line of prose ending in a period between the directive and `***`, the MAP builds and still needs its own END. Counting the terminators that end a line in a MAP made such a line matter, so the scanner now leaves the block out too, while a MAP or MODULE is open. How the block ends, from the help (OMIT, Language Reference, Compiler Directives: "ends with the line that contains the same string constant as the terminator. The entire terminating line is included in the OMIT block") and compiled here:

- **The terminator counts anywhere on a line**, inside a word too (`xx***yy`), and **in its own case**: `OMIT('EndOmit')` is not ended by `ENDOMIT` or `endomit`. A doubled quote in the directive is one quote in the terminator (`OMIT('end''s here')`).
- **The whole terminator line is omitted**, whatever else it holds.
- **The rest of the directive's own line is omitted**: after `OMIT('***');Helper(LONG)` Helper is not declared. With the terminator on that line (`OMIT('***') ! ***`) the block is that line alone.
- **A prototype before the directive on its line is declared**, and the block is omitted: `Helper(LONG);OMIT('***')`.
- **The conditional forms depend on a value the scanner does not have.** `OMIT('***',_NoSuchSwitch_)` omits nothing, and `COMPILE('***',_NoSuchSwitch_)` leaves its block out. The scanner reads both as lines of the MAP, as it always did: a block of prototypes is indexed whichever way its condition goes. What it counts on those lines is below (#920).

Outside a MAP the scanner read an OMIT block as code until #921 (below).

A MAP that opens and closes on one line was never read as a MAP (the scanner wants MAP alone on its line), so its depth is right either way; the prototype in `MAP;Local();END` is not indexed, nor the one in `MODULE('x');Helper(LONG);END`. `scanSourceForDeclarations` does not track MAP or MODULE: a MAP cannot be inside a structure it keeps on its stack, so that stack is empty there and a prototype line takes nothing off it.

## What a line of a MAP can be, and a conditional block in one (#920)

Asked before changing what the scanner counts on text a conditional block may leave out.

**A conditional block.**

- **`OMIT('***',_Yes_)` with `_Yes_ EQUATE(1)` leaves its block out**, as `COMPILE('***',_NoSuchSwitch_)` does: prose ending in a period, or in the word END, closes nothing, and the MAP still needs its END. The same inside a MODULE, which still needs its END.
- **A block that is compiled includes the line that holds its terminator.** After `COMPILE('***',_Yes_)`, `Helper PROCEDURE(LONG pValue) ! ***` declares Helper, and `Helper PROCEDURE(LONG pValue) END ! ***` closes the MAP: a MAP END after it is one too many. The terminator alone on its line (`***`, not in a comment) builds there.
- **A block that is left out ends at the first line that holds its terminator, whatever that line is**, and the whole line is left out. A nested directive that names the same terminator is such a line: after `COMPILE('***',_NoSuchSwitch_)`, the line `COMPILE('***',_Yes_)` ends the block and opens none, so prose after it is compiled and refused, and a `***` line after it has no block to end and is refused.
- **Blocks with different terminators nest.** Inside a compiled `COMPILE('+++',_Yes_)` block, a `COMPILE('***',_NoSuchSwitch_)` block leaves its prose out and the prototype after its `***` is declared. Inside a `COMPILE('+++',_NoSuchSwitch_)` block a `COMPILE('***',_Yes_)` directive is not read: the prose after its `***` is still left out, up to `+++`.
- **Not settled:** a block left out inside a compiled block that names the same terminator (`COMPILE('***',_Yes_)`, then `COMPILE('***',_NoSuchSwitch_)`, prose, `***`, a prototype, `***`). Clarion 12 builds it; Clarion 10 refuses it (`OMIT not terminated`). It is the one shape tried here on which the two compilers differ, and it is not among the cases.

**A prototype.**

- **A prototype needs no parameter list.** `Bare` alone on an indented line declares a procedure, and so do `Bare,LONG` and, at column 0, `Bare PROCEDURE`. Each closes the MAP with a terminator after it: `Bare END`, `Bare.`, `Bare,LONG END` and `Bare PROCEDURE END` build as the last line of a MAP with no END, and a MAP END after one is refused.
- **A return type needs no comma before it.** `Helper(LONG) LONG`, `Helper PROCEDURE(LONG pValue) LONG` and `Bare LONG` build, and `Helper(LONG) LONG END` closes the MAP.
- **What follows the name or the list must be a type or an attribute.** `Bare Thing` and `Helper(LONG) Thing` are refused (`Illegal return type or attribute`).
- **A return type is a name, `*Name`, `?` or `*?`.** `Ref(LONG),*STRING`, `Any1(LONG),?` and `Any2(LONG),*?` build; `Ref(LONG),&STRING` is refused (`Expected: <ID> *`).
- **The attributes a prototype of a MAP ends with are names, some with an argument:** `,LONG,PROC,C,RAW,NAME('x'),DLL(1)`, `,PASCAL,DLL(_Yes_)`, `,TYPE` and `,PRIVATE` build. `,VIRTUAL` and `,DERIVED` are refused there (`Prototype illegal outside of CLASS structure`).

So a line of prose has the shape of a prototype more often than it looks: `Moved.` is shaped like `Bare.`, and `Notes (old) moved.` like `Helper(LONG) LONG.`. Only the words tell them apart, and a return type can be a type the program declares.

**What the scanner does.** Prose can only be where the compiler does not read, and inside a MAP that is an OMIT or COMPILE block. The unconditional `OMIT('***')` block is left out (#919). For a conditional one, `OMIT('***',_Flag_)` or `COMPILE('***',_Flag_)`, the scanner does not have the value, so its lines may be prototypes or may be prose. From #919 until #920 prose there that ended in a period or in END closed the MAP early: a prototype with no PROCEDURE keyword after the block was not indexed, and the implementations-only scan listed the column-0 prototypes after it as bodies. `scanSourceForProcedures` now follows such a block while a MAP or MODULE is open, and inside it counts the terminators that end a line only when the line is written as a prototype is:

- `Name(...)` with its parentheses balanced, or `Label PROCEDURE` / `Label FUNCTION` with or without a list;
- then nothing, attributes after commas (`,LONG,PROC`, `,NAME('x')`, `,*STRING`, `,?`), a semicolon, or the terminators;
- or the line goes on from such a line that ended in `|`.

A MODULE header, an INCLUDE and a directive are written the same way, and a line that starts with END or is only periods closes as it always did. Outside a conditional block nothing changes: every line of a MAP counts, `Bare.` and `Helper(LONG) LONG END` included, because there the compiler reads each line.

The block is followed from its directive to the first line that holds its terminator, anywhere on that line and in the same case; that line is still a line of the block. A block inside it is not followed separately: if the outer one is left out the compiler does not read the inner directive, and if it is compiled the inner lines are lines of the outer block too. A directive that names the terminator of the block it is in ends that block, as it does for the compiler when the block is left out, and opens its own. The block is followed only while the MAP it was opened in is open: when that MAP closes inside the block and the terminator comes later, a MAP opened after it is read as outside the block. A conditional block opened before the MAP is not followed, and neither is `COMPILE('***')` with no condition, which is always compiled.

| a line inside a conditional block in a MAP | compiler, when the block is compiled | scanner, #919 | scanner, since #920 |
|---|---|---|---|
| `Helper PROCEDURE(LONG pValue) END`, `Helper(LONG),LONG.` | 1 | 1 | 1 |
| `Helper PROCEDURE(LONG pValue),LONG,PROC END END` | 2 | 2 | 2 |
| the last line of a prototype continued with `\|`, ending in `END` | 1 | 1 | 1 |
| `Bare PROCEDURE END` | 1 | 1 | 1 |
| `END`, `END END`, `..` on a line of their own | 1, 2, 2 | 1, 2, 2 | 1, 2, 2 |
| `Prose that ends in a period.`, `These were moved END` | refused | 1 | 0 |
| `Moved.`, `Notes (old) moved.`, `Removed, see the notes.` | refused | 1 | 0 |
| `Bare.`, `Bare END`, `Bare,LONG END`, `Bare LONG.` | 1 | 1 | 0 (limit) |
| `Helper(LONG) LONG END`, `Helper PROCEDURE(LONG pValue) LONG.` | 1 | 1 | 0 (limit) |
| `Notes (old), moved.`, `Old procedure, removed.`, `Gone(see the notes).` | refused | 1 | 1 (limit) |
| `END of the old notes` | refused | 1 | 1 (limit) |
| `...` (prose that is only periods) | refused | 3 | 3 (limit) |
| `Helper PROCEDURE(LONG pValue),DLL(Mode(Sub(Deep(1)))) END` | 1 | 1 | 0 (limit) |

**Limits, inside a conditional block only**, each pinned by a test:

- A prototype with no parameter list and no PROCEDURE keyword (`Bare.`, `Bare,LONG END`), or with no comma before its return type (`Helper(LONG) LONG END`), is read as prose: its terminator closes nothing, and the MAP stays open in the scanner.
- A prototype whose attribute has an argument nested three or more levels deep (`,DLL(Mode(Sub(Deep(1))))`) is read as prose too. Two levels (`,DLL(Mode(1))`) are read.
- Prose written as a prototype is (`Notes (old), moved.`), or starting with the word END, still closes the MAP early. A line starting with END closed a level before #919 too.
- Prose that is only periods (`...`) closes one level for each period. A period alone on its line in a block that is compiled must close, so such a line is counted as it is outside a block.
- Prose shaped like a prototype is indexed as one by the default scan (`Notes (old) moved.` gives a procedure `Notes`), as it always was.

## An unconditional OMIT block outside a MAP (#921)

Asked before making both scanners leave such a block out wherever it is. The block ends as it does inside a MAP (above): at the first line that holds the terminator.

- **In a data section the block declares nothing and opens nothing.** Prose (`This file is old`) builds inside it and is refused outside it (`Invalid FILE attribute`: the compiler reads `This file` as the start of a FILE declaration too). A structure header with no END (`Ghost GROUP`) opens nothing, in the global data section and in a procedure's: the variable and the CODE after the block are read as usual. A GROUP declared in the block is not declared (`Unknown identifier`). Neither is a CLASS: a class of the same name after the block is the only one, and without the OMIT the label is duplicated.
- **A column-0 `Ghost PROCEDURE()` and its code in the block start no procedure.** With the block in the global data section the program builds; without the OMIT it is refused.
- **Inside a structure the block takes its own lines out of the body and nothing else.** Between the fields of a GROUP or a QUEUE, or the members of a CLASS, the members either side are declared and the one inside is not (`Field not found`). An omitted END closes nothing: the field after the block is still a field of the GROUP, which needs its own END. An omitted GROUP header inside a CLASS opens nothing: the class END closes the class.
- **In a code section the block is not compiled.** A statement naming an unknown variable builds inside it, and so does prose. An omitted IF with no END opens nothing.
- **A block opened in one procedure can hold the start of another.** In the code of Local, a block holding a column-0 `Helper PROCEDURE()`, a variable of its own and its code: the line after the block is still Local's code (it can use Local's variable, and not the omitted procedure's), and the Helper written after Local is the only one. Without that one the build fails (`Missing procedure definition`).
- **The line rules are the same as inside a MAP.** The rest of the directive's own line is omitted (`OMIT('***');NoSuchVar = 1` builds); a statement before the directive on its line is compiled (`Count = 5;OMIT('***')`); the whole terminator line is omitted (`NoSuchVar = 1 ! ***`); `OMIT('***') ! ***` is a block of that line alone. `omit('***')` in lower case is the same directive.
- **A block that is never ended is refused** (`OMIT not terminated: ***`), in the data section and after the last procedure.
- **The directive may start at column 0. After a label it is refused** (`Skip OMIT('***')`: `OMIT misplaced`).
- **A conditional block's terminator counts inside an OMIT block nested in it.** In a MAP, `COMPILE('+++',_Yes_)`, then `OMIT('***')`, a line of prose holding `+++`, `***` and a prototype: the COMPILE block ends at the omitted line, the OMIT block runs on to its `***`, and the prototype is declared. A `+++` line after it has no block to end and is refused. With the condition false the OMIT directive is not read, and the `***` line is refused. Run on Clarion 10 only. `scanSourceForProcedures` does the same: it stops following the conditional block at the omitted line.

**What the scanners do.** Until #921 `scanSourceForDeclarations` read every line of such a block, and `scanSourceForProcedures` every line of one outside a MAP. Both now read their lines through one reader (`omitBlockReader`), which leaves the block out wherever it is: from the directive, with the rest of its line, to the first line that holds the terminator, with that whole line. What precedes the directive on its line is still read. Inside a MAP nothing changes from #919.

| in an `OMIT('***')` block outside a MAP | compiler | scanners, before #921 | scanners, since #921 |
|---|---|---|---|
| `This file is old` | not read | a FILE named This | not read |
| `Ghost GROUP`, `Ghost CLASS,TYPE` (a header with no END) | opens nothing | open until the next END: what follows is read as its members, and after a CLASS the procedures are not indexed | opens nothing |
| `END`, `Old LONG.`, prose ending in a period, inside a class body | closes nothing | closes the class: the prototypes after it are indexed as procedures, a GROUP member as a global type | closes nothing |
| `Old PROCEDURE()` at column 0 | starts no procedure | indexed, by the default scan and the implementations-only scan | not indexed |
| `Old EQUATE(1)`, `Colors ITEMIZE,PRE(Clr)` | not declared | indexed; the ITEMIZE prefix goes on to the EQUATEs after the block | not indexed |
| a prototype or a class in a local class or a data section | not declared | a method of the local class, a local class | not read |

**Limits**, each from reading the file without its conditions:

- The conditional forms are read as code, as they always were: `OMIT('***',_Flag_)` and `COMPILE('***',_Flag_)` depend on a value the scanners do not have. Prose in one is still read (`This file is old` there is still a FILE named This). `COMPILE('***')` with no condition is always compiled.
- An `OMIT('***')` directive inside a conditional block the compiler leaves out is taken as read: the scanners skip to its terminator, or to the end of the file when there is none.
- A block that is never ended runs to the end of the file. The compiler refuses such a source.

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

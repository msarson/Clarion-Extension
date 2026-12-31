# Changelog

All notable changes to the Clarion Extension are documented here.

---

## Recent Versions

### [1.0.12] - Unreleased

#### Navigation and hover

- **Find All References on a program's global data reaches modules that take their MEMBER from an INCLUDEd file.** Started from the global's declaration, from a call in the PROGRAM or from a class method's implementation, the search left out every use in such a module. [#892](https://github.com/msarson/Clarion-Extension/pull/892) @geircodes
- **TARGET, PRINTER and SYSTEM have a hover card.** A program's own variable of the same name keeps its own card, and SYSTEM on a WINDOW keeps its attribute card. [#900](https://github.com/msarson/Clarion-Extension/pull/900) @geircodes
- **Find All References on a field of a structure without PRE skips bare words spelled like it.** Such a field is reached only as `Struct.Field`, yet parameters, locals and the TARGET built-in of the same name were listed. [#901](https://github.com/msarson/Clarion-Extension/pull/901) @geircodes
- **Find All References on a word nothing declares no longer adopts another procedure's local.** The search took the first label spelled like it in any file, a ROUTINE's DATA local included, and listed unrelated symbols. [#902](https://github.com/msarson/Clarion-Extension/pull/902) @geircodes
- **Dot completion and hover read PRIVATE and PROTECTED from a member's attributes only.** A field such as `Hidden LONG,NAME('hidden|private')`, or a method with a parameter named Private, was taken as private and dropped from completion outside its class; PRIVATE on a `|` continuation line was missed. [#897](https://github.com/msarson/Clarion-Extension/pull/897) @geircodes
- **A `!` inside a string no longer cuts a declaration short.** `Bang STRING(5),NAME('a!b'),PRIVATE` lost everything after the `!` in hover, the outline and completion, and a one-line structure with such a string left its class open to the end of the file. [#898](https://github.com/msarson/Clarion-Extension/pull/898) @geircodes
- **A one-line structure closed by `END` no longer hides the procedures after its class.** With `Inner GROUP(PointType) END` inside a class, the procedures that followed were missing from Go to Definition, hover and the Procedures and Classes view until the next `END`. [#915](https://github.com/msarson/Clarion-Extension/pull/915) @geircodes
- **A one-line structure that also closes its class on the same line no longer hides what follows.** With `Inner GROUP(PointType) END.`, `END END` or `. END` as the last member of a class, the class was read as still open, and the procedures and types after it were missing from Go to Definition, hover and the Procedures and Classes view. [#917](https://github.com/msarson/Clarion-Extension/issues/917)
- **A field or prototype line that also closes its structure no longer hides what follows.** With `X LONG END` as the last field of a GROUP inside a class, `Run PROCEDURE() END` as the last prototype, or `END` on the last line of a header continued with `|`, the class was read as still open, and the procedures and types after it were missing from Go to Definition, hover and the Procedures and Classes view. [#918](https://github.com/msarson/Clarion-Extension/issues/918)
- **A prototype line that also closes its MAP or MODULE no longer hides what follows.** With `Helper PROCEDURE(LONG) END` or `Helper PROCEDURE(LONG).` as the last prototype, or a one-line `MODULE('x') END`, the MAP was read as still open: the procedures after it were missing from the Procedures and Classes view, and a class declared after the MAP hid the procedures that followed from Go to Definition and hover. [#919](https://github.com/msarson/Clarion-Extension/issues/919)
- **Text in an unconditional `OMIT` block is no longer read as code.** Inside `OMIT('***')` a line such as `This file is old` was indexed as a FILE named This and an omitted procedure was offered by Go to Definition and hover, and an omitted structure header or `END` hid the procedures and types that followed. The conditional forms, `OMIT('***',Flag)` and `COMPILE('***',Flag)`, are read as before. [#921](https://github.com/msarson/Clarion-Extension/issues/921)
- **A procedure or method body whose label holds a colon is indexed.** The bodies of `Fn:Co PROCEDURE()` and `Glo:Class.Method PROCEDURE()` in a program file or an include file were missing from the declaration index, which the unresolved-call check reads; the same label as a MAP prototype was already there. [#912](https://github.com/msarson/Clarion-Extension/issues/912)
- **Navigation reaches a procedure whose name holds a colon.** From a call to `Fn:Co`, Go to Implementation opened nothing, Go to Definition missed a body known only to the declaration index, and Find All References and Rename could leave out a prototype in an include file. They now answer as for a plain name. [#922](https://github.com/msarson/Clarion-Extension/issues/922)
- **Find All References and Rename on a procedure always hold the call they were started from, and every caller.** For a procedure prototyped in an include file that two programs include, or that no project owns and nothing includes, the list could leave out the call under the cursor and the other program's calls; with no solution loaded it left out calls in the program's MEMBER modules. [#923](https://github.com/msarson/Clarion-Extension/issues/923)
- **A call to a built-in is no longer taken for a method of a library class with the same name.** When a class header ran over several lines with its `MODULE` attribute on a continuation line, Go to Definition on `DISABLE(?Ok)` opened the class's `Disable` method and Find All References listed every such call under it. [#927](https://github.com/msarson/Clarion-Extension/issues/927)
- **A procedure with a body and no prototype gets a hover card and Go to Implementation.** When no MAP prototype is found for a call and Go to Definition opens the procedure's body, hover now shows a card built from the body's signature and Go to Implementation opens the body. [#929](https://github.com/msarson/Clarion-Extension/issues/929)
- **Find All References lists the calls to a procedure whose name ends in a colon.** A statement such as `Name:` alone on a line calls the procedure `Name:`; the list held its prototype and body and none of those calls. [#929](https://github.com/msarson/Clarion-Extension/issues/929)
- **Find All References and Rename on a procedure of a program outside the solution stay in that program.** Started in a MEMBER module of a PROGRAM file that no project of the loaded solution lists, the list also held the procedure of that name in other programs, and Rename edited it; started in the program file, it missed the calls in the program's own modules. [#926](https://github.com/msarson/Clarion-Extension/issues/926)
- **Find All References and Rename on a library procedure leave out a module's own procedure of the same name.** A `MEMBER()` module that declares the name in its own MAP had its prototype, calls and body listed with the library procedure, and in some solutions the rest of its project lost its real calls. [#928](https://github.com/msarson/Clarion-Extension/issues/928)
- **Find All References on a library procedure gives one answer for a source file that two projects list.** When one of the projects declared a procedure of that name for itself, a call in the shared file was listed or left out depending on the order of the projects in the solution. It is now listed. [#928](https://github.com/msarson/Clarion-Extension/issues/928)
- **Find All References lists occurrences inside an unconditional `OMIT` block.** They were left out of the list and of the reference count above a declaration, although Rename edits them; the list now holds the same places a rename changes. Diagnostics still skip omitted lines. [#930](https://github.com/msarson/Clarion-Extension/issues/930)
- **Find All References and Rename find a procedure prototyped in a `.clw` file that a MAP includes.** A library map file writes its prototypes as `Name(parameters)`, indented, inside a MODULE block; a call of such a procedure listed nothing, after a long wait on a large solution. The prototype is now found the way Go to Definition finds it. [#924](https://github.com/msarson/Clarion-Extension/issues/924)
- **Find All References on a call of a built-in answers at once.** With nothing in the program declared under that name there is nothing to list, yet the request read every source of the solution before saying so. [#924](https://github.com/msarson/Clarion-Extension/issues/924)
- **An interface method's prototype is looked up in its own interface only.** For a `Class.Interface.Method` implementation whose interface is in an INCLUDE file, an interface ending with `END ! comment` or with `.` let the lookup run on and pick a prototype of the next interface. [#906](https://github.com/msarson/Clarion-Extension/issues/906)
- **Find All References and Rename on a procedure leave out a variable of the same name.** A local variable, a routine's variable, a parameter or module data spelled like a procedure, in another module of its project, was listed with the procedure and rename would have edited it. A call beside such a variable is still the procedure's, and is no longer listed with the variable. [#925](https://github.com/msarson/Clarion-Extension/issues/925)
- **Find All References searches the right project when two projects have a file of the same name.** For a procedure prototyped in the PROGRAM's MAP, a global used in a MEMBER module, or a local class, the search could run over the other project's files, listing its same-named symbols and missing real uses. [#894](https://github.com/msarson/Clarion-Extension/issues/894)
- **A module that takes its MEMBER from an INCLUDEd file is treated as a module of its program everywhere.** Find All References on its own MAP procedures, module data and local classes searched the wrong files, and completion, signature help and overload selection could not see the program's declarations. [#893](https://github.com/msarson/Clarion-Extension/issues/893)
- **Completion in a module offers the procedures its program's MAP declares.** When the module's MAP and the program's MAP started on the same line, the usual layout, the program's procedures were left out. [#907](https://github.com/msarson/Clarion-Extension/issues/907)
- **A field equate that comes from a control's USE variable resolves.** `USE(Order)` makes `?Order`, `USE(Totals[2])` makes `?Totals_2` and `USE(Cust.Name)` makes `?Cust:Name`; hover, Go to Definition and Find All References answered nothing for them, and `?` completion did not offer them. When two controls in one window declare the same equate it names the later one, as the compiler has it. [#455](https://github.com/msarson/Clarion-Extension/issues/455)
- **A Procedures and Classes view lists what each project implements.** Beside the Solution View, each project expands to its classes, with their methods, and its procedures, each with the classes declared inside it; a click opens the file at that line. A project's contents are fetched when it is first expanded. [#911](https://github.com/msarson/Clarion-Extension/issues/911)
- **The Procedures and Classes view follows the editor.** While it is showing, it selects the procedure or method the cursor is in, loading that file's project if it is not yet expanded. `clarion.projectContents.followEditor` turns it off. [#914](https://github.com/msarson/Clarion-Extension/issues/914)
- **Find All References and Rename see names typed but not yet saved in other open files.** A search started in one file could skip another open file whose unsaved text held the name, so the use was not listed and a rename left it behind; after a file was closed without saving, uses still on disk could be skipped. [#938](https://github.com/msarson/Clarion-Extension/issues/938)
- **Hover on a call to an overloaded procedure links the body of its own overload.** With the bodies in the module a MODULE names, the card showed the right prototype beside a link to the first body of that name, and Go to Implementation opened that first body too. [#946](https://github.com/msarson/Clarion-Extension/issues/946)
- **Go to Definition and Go to Implementation open the overload a variable argument picks.** For a procedure with two prototypes that differ in a by-reference type, they went to the first prototype and its body whatever the declared type of the variable passed, and so did hover when the call was in a MEMBER module. All three now make the same pick, wherever the prototypes are declared. [#948](https://github.com/msarson/Clarion-Extension/issues/948)
- **Overloads whose parameter lists continue on a second line are told apart.** Only the first line of such a prototype or procedure header was read, so hover and Go to Implementation answered with the first overload and its body for every call. [#948](https://github.com/msarson/Clarion-Extension/issues/948)
- **A hover card shows the lines of an open file as the editor holds them.** With the declaring file open and edited but not saved, the card could show the saved line of that number, and the link to a method's body, like Go to Implementation on an overloaded method, could point at the line the body was saved on. [#945](https://github.com/msarson/Clarion-Extension/issues/945)
- **Go to Definition follows a declaration that has moved.** The place found for a word was kept until a file change was reported, so after an unsaved edit in the declaring file, or a change to it on disk that nothing reported, the old line was opened. [#945](https://github.com/msarson/Clarion-Extension/issues/945)
- **Find All References on an interface method leaves out a method of the same name in another interface.** The list held every method spelled like it, whichever interface declared it, and a call through a reference to another interface when a variable of the same name referred to this one elsewhere in the file. [#939](https://github.com/msarson/Clarion-Extension/issues/939)
- **Find All References on an interface method or an `IMPLEMENTS` name finds what is declared in another file.** A call such as `SELF.Member.Method`, where the member is declared `&Interface` in the class's include file, or a call through a global reference, is now listed; so is a class that implements the interface in an include file reached only through the redirection file. [#939](https://github.com/msarson/Clarion-Extension/issues/939)
- **A member written on a continuation line after the dot is recognised.** With `SELF |` on one line and `.Member` on the next, hover, Go to Definition and Go to Implementation answered nothing on the member, and Find All References and Rename passed it over. [#940](https://github.com/msarson/Clarion-Extension/issues/940)
- **From a MEMBER module, a call whose arguments leave the overload open opens the first prototype.** With the prototypes in the program's MAP, one of them with no parameters, Go to Definition and Go to Implementation opened that one and its body while hover showed the first. A call with the word PROCEDURE or FUNCTION in its comment or in a string did the same in any module. All three now answer with the first prototype and its body. [#952](https://github.com/msarson/Clarion-Extension/issues/952)
- **A procedure named like an attribute, such as First, Name or Type, is found and called like any other.** Find All References and Rename listed nothing for it, call hierarchy did not see its calls, and hover on a call of a procedure named Type showed the TYPE card; where the same word is an attribute, as in `,NAME('x')` or `,PRE(X)`, hover and Go to Definition no longer open the procedure. The opt-in unresolved-call check now also warns on a call of such a name that nothing declares, and a call of a PRIVATE procedure of such a name from another module is now flagged as the compiler flags it. [#960](https://github.com/msarson/Clarion-Extension/issues/960)
- **A member reached through a field of a prefixed GROUP resolves.** On `REC:Item.Total`, with `Item &Thing` in `Rec GROUP,PRE(REC)`, or on `REC:Grp.Qty` with `Grp` a GROUP inside it, Go to Definition went to the outer GROUP and hover showed no card; Find All References and Rename now also list `Rec.Item.Total`, and list every use from `REC:Grp.Qty`. [#955](https://github.com/msarson/Clarion-Extension/issues/955)
- **A field of a FILE's record is no longer confused with a class member of the same name.** Go to Definition, hover and Find All References now answer for the field from its declaration and from every form, such as `PER:Street`, `Pers.Addr.Street` and `Pers.Record.Code`, and for a field of a GROUP with its own PRE by the outer prefix (`PER:Width`), as the compiler names it. [#966](https://github.com/msarson/Clarion-Extension/issues/966)
- **A field, variable or procedure named like a built-in, such as Size, Clip or Next, is answered as itself.** Find All References and Rename on `Grp.Size` listed nothing, hover on a variable `Clip` showed a built-in card, and a program's own `Clip` or `Next` procedure called from another module got the built-in's hover, signature help and parameter hints and was left out of its caller's outgoing calls. A call such as `CLIP(S)` or `SIZE(Grp)` that no procedure of the program answers is still the built-in, and no longer opens a variable or field of that name. [#963](https://github.com/msarson/Clarion-Extension/issues/963)
- **Find All References and Rename find a field used through a prefix that is also a Clarion word.** With `PRE(BOX)`, `PRE(KEY)`, `PRE(DATA)`, `PRE(COLOR)` or `PRE(INCLUDE)`, a use such as `BOX:Width`, or of a label such as `Color:Plum`, was left out of the list and out of the rename, and hover on a field named in a KEY showed the KEY. [#969](https://github.com/msarson/Clarion-Extension/issues/969)
- **A field of a GROUP or QUEUE without PRE is no longer confused with a class member of the same name.** Go to Definition, hover, Find All References and Rename now answer for the field from its declaration and from uses such as `Sums.Total` and `Outer.Inner.Total`, including from a MEMBER module. [#970](https://github.com/msarson/Clarion-Extension/issues/970)
- **A global declared after a class member of the same name is no longer taken for the member.** A bare name never names a member of a CLASS or an INTERFACE, so Go to Definition, hover, Find All References and Rename on the global's declaration, on a use such as `Total = 3` and on `LIKE(Total)` now answer for the global, and on the member's declaration for the member. Hover on a `LIKE(...)` that names a variable now shows its card. [#975](https://github.com/msarson/Clarion-Extension/issues/975)
- **A call names the built-in or the program's own procedure of that name by its number of arguments.** Beside a procedure `Clip(STRING,LONG)`, hover, Go to Definition, Go to Implementation and the caller's outgoing calls now read `CLIP(T)` as the built-in and `CLIP(T, 2)` as the procedure, as the compiler does; signature help lists both, the procedure first. A procedure named SIZE still replaces the built-in, as the compiler has it. [#967](https://github.com/msarson/Clarion-Extension/issues/967)
- **Go to Implementation on a method call opens the method, not a procedure of the same name.** On `Obj.Open(1)`, `SELF.Open(1)` or `PARENT.Open(1)` beside a MAP procedure `Open`, it opened the procedure's body; it now opens the body of the method Go to Definition names. [#976](https://github.com/msarson/Clarion-Extension/issues/976)
- **Outgoing calls in the call hierarchy list method calls.** Calls such as `SELF.Reset()`, `PARENT.Open(1)`, `Obj.Save(x)`, a bare `SELF.Reset` statement and a method call inside an expression were left out; each is now listed under the method Go to Definition names. A plain call after a continued `.Open(1)` is no longer filed under that method. [#977](https://github.com/msarson/Clarion-Extension/issues/977)
- **Incoming calls in the call hierarchy list a method's callers.** For a method they were always empty; they now list each member call that Go to Definition resolves to it, so a call of an override is not listed under the method it overrides. Starting the call hierarchy on the method name of a call such as `Obj.Open(1)` now gives that method, not the procedure the call is in. [#981](https://github.com/msarson/Clarion-Extension/issues/981)
- **A built-in call after a statement's `.` terminator is read by its argument count.** In `IF x THEN y = 1. Clip(s)` beside a procedure `Clip(STRING,LONG)`, Go to Implementation and outgoing calls took `Clip(s)` for a call of the procedure; it is the built-in, as elsewhere on a line. [#977](https://github.com/msarson/Clarion-Extension/issues/977)
- **A variable named like a built-in that takes no arguments is found where it is used as a value.** In `X = Today`, `IF ErrorCode THEN` or `Take(Today)`, hover showed the built-in's card and Go to Definition and Find All References did not reach a variable of that name. As the compiler has it, the bare name is the built-in only as a whole statement, such as `YIELD`; a call written with its brackets, such as `TODAY()`, is still the built-in. [#974](https://github.com/msarson/Clarion-Extension/issues/974)
- **Find All References on a global variable leaves out calls of its name.** Beside a global `Clip`, a `CLIP(S)` call in another file, or a bare statement such as `COMMIT` beside a global `Commit`, was listed as a use of the variable. A variable is never called, as was already the case for locals, parameters and module data. [#982](https://github.com/msarson/Clarion-Extension/issues/982)
- **Find All References on a method lists its calls through a chain.** A call such as `SELF.Inner.Open(1)`, where `Inner` is a reference to the class, was found only from the method's declaration, and only in a module that declares the class itself. It is now listed from the declaration, the implementation and any call, as are the method's incoming calls in the call hierarchy. [#986](https://github.com/msarson/Clarion-Extension/issues/986)
- **Find All References on an overloaded method's implementation lists that overload's calls.** Started on `ObjType.Log PROCEDURE(*STRING s)` beside `Log PROCEDURE(LONG a)`, the list held the other overload's calls; it now matches the overload Go to Definition and Go to Implementation choose. [#989](https://github.com/msarson/Clarion-Extension/issues/989)
- **Hover, Go to Definition, Find All References and the call hierarchy read a bare procedure call wherever a statement starts.** A call without brackets after THEN, ELSE, a `;` or a label, or written `Proc |` with its arguments on the next line, was missed by some of them, and the first word of a continuation line is no longer taken for one. [#983](https://github.com/msarson/Clarion-Extension/issues/983)
- **Find All References and Rename on a virtual method include every override's prototype.** The list held each override's implementation but not its `DERIVED` prototype in the derived class, so a rename left those prototypes under the old name. A rename started on an override is now refused with a message naming the method at the top, for example "Open overrides Base.Open: rename Base.Open to rename every override". [#992](https://github.com/msarson/Clarion-Extension/issues/992)
- **Go to Definition on a method's implementation header opens its own class's prototype.** With the class in an include file and the body in a MEMBER module, it could open a parent's prototype or another overload's, and hover showed the first overload. [#993](https://github.com/msarson/Clarion-Extension/issues/993)
- **The call hierarchy starts from a method's prototype in its class.** On the prototype in an include file it gave no item; it now gives the method, as from its implementation header, with its calls. [#991](https://github.com/msarson/Clarion-Extension/issues/991)
- **Go to Implementation and hover keep to an overloaded method's own body.** On the implementation header of a second overload, Go to Implementation opened the first overload's body, and hover on a prototype linked the first body of that name. [#995](https://github.com/msarson/Clarion-Extension/issues/995)
- **Find All References and Rename on a method that is not virtual leave out a derived class's method of the same name.** Calls that reach the derived class's own method no longer appear in the parent method's list, and a rename of the parent method no longer renames them. [#994](https://github.com/msarson/Clarion-Extension/issues/994)
- **Class members are no longer hidden by a member named Queue, Group or Record, or by a prefixed GROUP.** Hover, Go to Definition and completion now read every member declared after a method named `Queue`, a data member named `Group` or a `Pre:G GROUP`, and none of the next class's. [#997](https://github.com/msarson/Clarion-Extension/issues/997)
- **A method named like a structure keyword keeps its whole name on its implementation line.** The outline and the call hierarchy showed a clipped name for a method such as `Queue`, `Group` or `Record`. [#996](https://github.com/msarson/Clarion-Extension/issues/996)
- **Find All References and Rename handle a method declaration continued with `|`.** A `VIRTUAL` or `DERIVED` on the continuation line is now seen, and References and Rename from a continued overload pick that overload. [#998](https://github.com/msarson/Clarion-Extension/issues/998)
- **Find All References, Rename and incoming calls reach members through a label spelled like a control or attribute.** Uses such as `Box.Dims.Wide = 1` or `Name.Go()` were left out when the label was also a word such as `Box`, `List`, `Name`, `Type` or `Width`. [#980](https://github.com/msarson/Clarion-Extension/issues/980)
- **Find All References, Rename, Go to Definition, Go to Implementation and hover pick an overload from a method call continued with `|`.** The arguments on the continuation lines now count, so a call split across lines reaches the same overload as on one line. [#999](https://github.com/msarson/Clarion-Extension/issues/999)
- **A label spelled Embed or Endsection is read as a label.** A class such as `Embed CLASS` declared nothing, so its members, its method implementations and the uses through it were missed. Neither word is a compiler directive. [#1000](https://github.com/msarson/Clarion-Extension/issues/1000)
- **Go to Definition, Go to Implementation and hover pick an overload from a call, header or prototype continued with `|`.** A split call to an overloaded MAP procedure, and a method's or procedure's implementation header or prototype split across lines, now reach the same overload as when written on one line. [#1001](https://github.com/msarson/Clarion-Extension/issues/1001), [#962](https://github.com/msarson/Clarion-Extension/issues/962)
- **A call through an interface reference in a MEMBER file reaches the interface declared in the PROGRAM file.** Hover now picks the overload by its argument count under an interface-method title, and Go to Definition, Go to Implementation and Find All References from the call find it. Find All References from one overload's prototype no longer lists the other overloads. [#1003](https://github.com/msarson/Clarion-Extension/issues/1003), [#1007](https://github.com/msarson/Clarion-Extension/issues/1007)
- **A comma or parenthesis inside a quoted argument no longer changes the overload a call picks.** `Shut('a,b')` and `Shut(Grid[1,2])` were counted as two arguments and `Shut('x)', 'y')` as one, so Go to Definition, Go to Implementation, hover, Find All References and Rename could land on another overload, and a discarded return value could go unreported. [#1002](https://github.com/msarson/Clarion-Extension/issues/1002)
- **Find All References and Rename list a `PRE:Field` use under the cursor when its structure is declared in an included file.** From `STK:Level`, with `Stk GROUP,PRE(STK)` in an included file, the use under the cursor was missing from the list, so Rename left it under the old name and the program no longer built. [#1015](https://github.com/msarson/Clarion-Extension/issues/1015)
- **Go to Implementation and Find All References from an interface method reach its implementing bodies.** From a call through an interface reference, or from the method's prototype in the INTERFACE, Go to Implementation opens the `Class.Interface.Method` body of the overload in use (one per implementing class), never a class's own method of the same name. Find All References from the call now lists that body too. [#1008](https://github.com/msarson/Clarion-Extension/issues/1008)
- **Find All References and Rename handle a member access written with a space before the dot.** `SELF .Total`, `Obj .Apply(4)`, `SELF.In .Total` and `I .Shut()` are valid Clarion. Started from such a use, the search found nothing, and from the declaration or another use it was left out, so Rename did not rewrite it. [#951](https://github.com/msarson/Clarion-Extension/issues/951)
- **Go to Definition, Find All References and Rename answer nothing for a `PRE:Name` that names no field of the structure.** `REC:Nope`, with `Rec GROUP,PRE(REC)` declaring no `Nope`, is an unknown identifier to the compiler, but Go to Definition went to the GROUP's line and References and Rename listed the use. [#972](https://github.com/msarson/Clarion-Extension/issues/972)
- **Find All References on a PROCEDURE line answers for the word under the cursor.** On a line with a reference count above it, a search on a parameter could return the list of whichever word was searched first, and the count above the procedure then showed that word's total. The same happened with the class name in `Counter.Add` and the parent in `CLASS(Parent)`. [#1022](https://github.com/msarson/Clarion-Extension/pull/1022) @geircodes
- **The hover card of a parameter shows its location on a line of its own.** The card names the procedure or method that declares the parameter, then links to its line, laid out like the card of a routine. [#1023](https://github.com/msarson/Clarion-Extension/pull/1023) @geircodes
- **A file opened under a short 8.3 path is the same file as under its long one.** Hover ignored its unsaved edits, and Find All References and Rename missed places in it or listed them twice. Results name the file by the path it was opened with. [#1026](https://github.com/msarson/Clarion-Extension/issues/1026)

#### Diagnostics

- **Calls with `!` in a string argument now warn when the return value is discarded.** A trailing comment after `MyClass.Shut('done!')` stays outside the warning range. [#1013](https://github.com/msarson/Clarion-Extension/issues/1013)
- **PRINTER, TARGET and SYSTEM are no longer reported as undeclared.** `PRINTER{PROPPRINT:Device}` and `TARGET{PROP:Text}` were flagged by the undeclared-variable check. [#899](https://github.com/msarson/Clarion-Extension/pull/899) @geircodes
- **The missing-implementation check reads a MAP prototype's DLL attribute correctly.** A `,DLL` written only in a trailing comment no longer exempts a prototype, and in a file with LF line endings `NAME('a!b'),DLL` no longer loses its DLL. [#904](https://github.com/msarson/Clarion-Extension/issues/904)
- **Unreachable-code shading skips code that does not compile.** A RETURN or ELSE in an OMIT block, or in a COMPILE or OMIT block whose EQUATE leaves it out, no longer shades live code or hides dead code, and the OMIT or COMPILE line itself is not shaded. A RETURN in a conditional block whose switch is not known shades nothing, since a build may leave it out. [#874](https://github.com/msarson/Clarion-Extension/issues/874)
- **A file closed and opened again without an edit gets its diagnostics.** They stayed empty until the first edit. [#938](https://github.com/msarson/Clarion-Extension/issues/938)
- **A tab closed and opened again while open files are being re-checked gets its diagnostics.** Closed during the check that follows startup or a change of settings, and opened again without an edit, it could show none until its first edit. [#943](https://github.com/msarson/Clarion-Extension/issues/943)
- **The discarded return value warning no longer depends on which files were looked at first.** A call to a procedure declared in the program's MAP, or in a file that MAP includes, was warned only after a hover, a Go to Definition or an earlier check had read the declaring file. It is now warned as soon as the file is checked. [#937](https://github.com/msarson/Clarion-Extension/issues/937)
- **The VIEW field check no longer reads a FILE from an INCLUDE that does not compile.** With the program file closed, a FILE declared in an INCLUDE inside an OMIT or COMPILE block that is left out was used to judge a VIEW's fields, so a valid field could be reported as missing. [#937](https://github.com/msarson/Clarion-Extension/issues/937)
- **The missing include check reads an open program file as the editor holds it.** When the program a module belongs to, or the module that includes a file, is open with unsaved changes, the check now reads those changes instead of the saved file. [#937](https://github.com/msarson/Clarion-Extension/issues/937)
- **The VIEW field check skips an INCLUDE that does not compile in an open, edited program file too.** Just after an edit in the open program file, a FILE declared in an INCLUDE inside an OMIT or COMPILE block that is left out could again be used to judge a VIEW's fields. [#945](https://github.com/msarson/Clarion-Extension/issues/945)
- **The discarded return value warning appears at once in a module outside the solution, and with no solution loaded.** A call to a procedure of the program's MAP was warned there only after the file's first edit. A call to a procedure declared in a file that is included both inside a MAP and outside it is now warned too, and directive lines such as `SECTION` in a file a MAP includes are no longer recorded as procedures. When the check reaches its limit of files to read, an information line at the top of the file says so. [#944](https://github.com/msarson/Clarion-Extension/issues/944)
- **Go to Symbol in Workspace lists the symbols of a project file found through the redirection file.** A project file that is not in its project's folder was searched only after the Solution view had expanded it. It is now found as the Solution view finds it. [#959](https://github.com/msarson/Clarion-Extension/issues/959)
- **A bare use of a class member's name is reported as undeclared.** With no global of that name, `Total = 2` beside `Thing CLASS` / `Total LONG` is `Unknown identifier` to the compiler, in program code and in a method of the class; it is now flagged. `Thing.Total` and `SELF.Total` are not. [#975](https://github.com/msarson/Clarion-Extension/issues/975)
- **The unresolved procedure call check reads a bare call followed by a comment or ended by `.`.** A statement such as `MissingProc  ! tidy up` or `MissingProc.` calling a procedure declared nowhere was not reported; it now is, and the call hierarchy lists such a call too. [#977](https://github.com/msarson/Clarion-Extension/issues/977)
- **The undeclared variable check reports a name spelled like a built-in that nothing declares.** `Size = 1`, `X = Today` or `IF ERRORCODE THEN` with no such variable is refused by the compiler as "Unknown identifier", and is now reported; a call written with its brackets, such as `CLIP(T)` or `ERRORCODE()`, and a statement such as `YIELD` are still the built-in. Names the tokenizer reads as property words, such as Width or Text, are checked too. [#967](https://github.com/msarson/Clarion-Extension/issues/967)
- **The unresolved procedure call and PRIVATE checks read a bare call after THEN, ELSE, `;` or a label.** In `IF X THEN Tidy ELSE Shut(1).` or `CASE X; OF 1; DoIt; OF 2; DoIt2.`, a call of a procedure declared nowhere, or of a PRIVATE procedure of another module, was not reported. A name on a line continued with `|`, such as `Total.`, is no longer reported as a call. [#990](https://github.com/msarson/Clarion-Extension/issues/990)
- **The undeclared variable check reads values after THEN and ELSE and on continuation lines.** `IF X THEN B = Amount2.`, `ELSE B = Amount2` and `B = |` followed by `Amount2` are now reported when nothing declares Amount2, as the same value on a line of its own already was. [#984](https://github.com/msarson/Clarion-Extension/issues/984)

#### Syntax

- **A blank line after a `|` continuation ends the statement.** As the compiler has it, a line that is empty or holds only spaces or tabs after a continuation ends the statement, and the next line starts a new one; a line holding only the `|` still carries the statement on. A `MODULE` or a parenthesis on the far side of such a line was read as part of the statement before it. [#954](https://github.com/msarson/Clarion-Extension/issues/954)

#### Editing

- **Introduce EQUATE sees a `|` continuation that is followed by a comment.** On a continuation line of a data declaration, the EQUATE went between the declaration's lines instead of before its first line when the line above ended `| ! note`. [#905](https://github.com/msarson/Clarion-Extension/issues/905)
- **Introduce EQUATE and the MAP declaration quick fixes place their edit by the text the editor holds.** When the program file they edit was open with unsaved changes, the new line was placed by the saved file's line numbers and could land in the wrong place. [#941](https://github.com/msarson/Clarion-Extension/issues/941)
- **Rename on a prefixed field offers the field name only.** On `REC:Qty` the rename box held the whole `REC:Qty` while the rename rewrote only `Qty`, so keeping the prefix wrote `REC:REC:NewQty`. The box now holds `Qty`, and a new name that includes the prefix is refused. [#964](https://github.com/msarson/Clarion-Extension/issues/964)

#### Performance

- **Find All References on a procedure of a program outside the solution searches that program only.** For a PROGRAM file that no project of the loaded solution lists, the search read every project's files to find a list that never left the program. [#926](https://github.com/msarson/Clarion-Extension/issues/926)
- **Source is read into tokens faster.** Everything that reads a source file gains: opening a file, diagnostics, and Find All References and Rename over a large solution, about a sixth faster on that step. Results are unchanged. [#932](https://github.com/msarson/Clarion-Extension/issues/932)
- **A repeated Find All References on a class member is faster in a solution with several programs.** The search, and a Rename, no longer works out each program's global data again on every request, only when a program's source has changed: about a seventh faster on a repeat. Results are unchanged. [#933](https://github.com/msarson/Clarion-Extension/issues/933)
- **Find All References on an interface method or an `IMPLEMENTS` name is much faster in a large solution.** The search now reads only the files that mention the name, instead of every source file in the solution. Results are unchanged. [#934](https://github.com/msarson/Clarion-Extension/issues/934)
- **Find All References no longer keeps the files it checks as if they were open in the editor.** Files that are not open are read through the bounded, date-checked cache instead, so memory grows far less with each wide search. Results are unchanged. [#935](https://github.com/msarson/Clarion-Extension/issues/935)
- **Find All References and Rename on a class member are about twice as fast in a large solution.** In each file that is not open, the search now reads only the declarations and the lines that mention the name. Results are unchanged. [#936](https://github.com/msarson/Clarion-Extension/issues/936)
- **Memory no longer grows with each hover or Go to Definition into a file that is not open.** Those files were kept as if they were open in the editor, for as long as the session ran. They are now read through the bounded, date-checked cache, so a change to one on disk is also seen. [#937](https://github.com/msarson/Clarion-Extension/issues/937)
- **Completion, quick fixes, call hierarchy, the MAP declaration check, the solution tree and Go to Symbol in Workspace no longer keep the files they read as if they were open in the editor.** A file that is not open is read through the bounded, date-checked cache, or for Go to Symbol in Workspace kept only as its list of symbols, so memory no longer grows with each of them and a change to the file on disk is seen. [#941](https://github.com/msarson/Clarion-Extension/issues/941)

#### Maintenance

- **glob, minimatch, semver and the language client are on versions with their published security fixes.** The language client moves from version 10 to 12, the first that works with the fixed minimatch, and a build from a checkout now has the same one as a release. [#1028](https://github.com/msarson/Clarion-Extension/issues/1028) [#1029](https://github.com/msarson/Clarion-Extension/issues/1029)

---

### [1.0.11] - 2026-11-26

![32 fixes](https://img.shields.io/badge/fixes-32-1f6feb?style=flat-square) ![2 new](https://img.shields.io/badge/new-2-2da44e?style=flat-square) ![1 performance](https://img.shields.io/badge/performance-1-8250df?style=flat-square)

Thirty-five changes. Find All References keeps apart fields, class members, parameters and keywords that share a name, reaches accesses through colon-named objects and modules that take their MEMBER from an INCLUDEd file, and is about twice as fast on a structure's field. Hover cards describe an attribute where it is used and the CASE hover lists its branches, and the project page sets or clears a source's Generated mark. Contributions from [@geircodes](https://github.com/geircodes).

#### Navigation and hover

- **Completion and hover no longer offer four runtime properties Clarion does not have.** PROP:Break, PROP:Select, PROP:Slider and PROP:Ticks are declared nowhere and do not compile; the properties that do their job, PROP:NoTicks, PROP:SliderPos, PROP:RangeLow and PROP:RangeHigh, now have cards of their own. [#847](https://github.com/msarson/Clarion-Extension/issues/847)
- **Go to Symbol in Workspace lists a declaration by its label.** Ctrl+T showed and searched the Structure view's text, `GROUP (GLO:Settings),PRE(GLO)`, so typing GROUP returned every group. It now shows `GLO:Settings` with the type and attributes beside it. [#859](https://github.com/msarson/Clarion-Extension/issues/859)
- **Find All References reaches callers of a procedure prototyped in an .inc the PROGRAM includes.** Callers in modules that take their MEMBER from an INCLUDEd file were missed, and an older copy of the prototype in a later .red folder could be listed in place of the real one. [#854](https://github.com/msarson/Clarion-Extension/pull/854) @geircodes
- **Find All References and Rename work on a `?Name` control.** References on a field equate returned nothing. It now lists the control's USE() and every use that refers to the same control in the file, including uses in the window's local class methods, and Rename rewrites them while keeping the `?`. [#862](https://github.com/msarson/Clarion-Extension/pull/862) @geircodes
- **The hover on a CASE, an OF or an END lists the CASE's branches.** Each branch is one row, with its line number as a link, its source line and its comment, and the hovered branch is marked. A long CASE shows 40 branches and a link to the rest. [#857](https://github.com/msarson/Clarion-Extension/pull/857) @geircodes
- **A module that takes its MEMBER from an INCLUDEd file works with every feature.** Go to Implementation, the hover's links, Go to Definition, Find All References and the MAP, unresolved-call and PRIVATE checks now all follow the INCLUDE to the MEMBER statement. Before, only some of them did, so Ctrl+F12 on a call to a procedure in the PROGRAM's MAP did nothing. [#867](https://github.com/msarson/Clarion-Extension/pull/867) @geircodes
- **A method's trailing comment stays out of its hover header.** With a `!` comment after the declaration, the card's first line read the comment as part of the return type. [#868](https://github.com/msarson/Clarion-Extension/pull/868) @geircodes
- **Find All References finds a GROUP field written as `Group.Field`.** For a GROUP without PRE(), References on the field returned only its declaration. [#869](https://github.com/msarson/Clarion-Extension/pull/869) @geircodes
- **A variable after a concatenation `&` is found by Find All References.** In code, `'Rows: ' & Num` was read as a reference declaration, so the use of Num was missed. [#870](https://github.com/msarson/Clarion-Extension/pull/870) @geircodes
- **ERRORCODE returns a LONG and FILEERRORCODE a STRING.** The hover and signature help had the two return types swapped. [#871](https://github.com/msarson/Clarion-Extension/pull/871) @geircodes
- **A CODE or DATA written at column 0 still starts the code or data section.** The outline read the code below such a CODE as declarations and listed code lines as variables. [#872](https://github.com/msarson/Clarion-Extension/pull/872) @geircodes
- **Text from a file that is not open reads in the editor's encoding.** A comment or string in an INCLUDEd file saved in an ANSI code page, Windows-1251 Cyrillic for example, showed as replacement characters in hovers and cards. Files that are not open now decode as VS Code decodes Clarion files: as UTF-8 when the bytes are UTF-8, and otherwise with `files.encoding`. [#879](https://github.com/msarson/Clarion-Extension/issues/879)
- **The IMM, CENTER, FULL, ALRT and SCROLL cards describe the attribute where it is used.** IMM on a WINDOW showed the text for a control, and that text was wrong for most controls. CENTER on a control described window position, FULL a full-screen window and SCROLL a scrolling TEXT. Each card now follows the Language Reference for the window or control the attribute is on. [#889](https://github.com/msarson/Clarion-Extension/issues/889)
- **The hover on a call to an overloaded procedure shows the prototype the call's arguments pick.** A variable argument was not typed, so `Fmt(S)` with S a STRING showed whichever prototype came first. When the arguments cannot pick one, the card lists the prototypes they leave open. [#881](https://github.com/msarson/Clarion-Extension/issues/881)
- **The card on a QUEUE or GROUP declared with a parent counts the parent's fields.** `ExtQ QUEUE(BaseQ)` begins with BaseQ's fields, but its card counted only the fields written inside it. It now reads, for example, "4 fields (3 from `BaseQ`)". [#882](https://github.com/msarson/Clarion-Extension/issues/882)
- **An OF or ELSE inside an OMIT block is not a branch of the CASE or IF around it.** The CASE hover listed such a branch, and an omitted OF could stand in for the OF that a live OROF needs. [#873](https://github.com/msarson/Clarion-Extension/pull/873) @geircodes
- **A label spelled like a keyword shows its own hover card.** A field named `Code` in a GROUP, or a global named `Map`, showed the card for the CODE or MAP keyword instead of the declaration. [#883](https://github.com/msarson/Clarion-Extension/pull/883) @geircodes
- **Find All References on a name spelled like a keyword leaves out the keyword.** References on a field or variable named `Code` listed every CODE statement, and on `Window` the WINDOW keyword of its own declaration. [#884](https://github.com/msarson/Clarion-Extension/pull/884) @geircodes
- **Find All References lists no lines from assembler or C++ sources.** A module named in a MAP, a CLASS's MODULE or LINK, or the project, such as a `.a`, `.asm`, `.cpp` or `.hpp` file, was read as Clarion, and its text could show up as references. [#888](https://github.com/msarson/Clarion-Extension/pull/888) @geircodes [#891](https://github.com/msarson/Clarion-Extension/issues/891)
- **Find All References finds a class member reached through a colon-named object.** An access such as `Glo:Obj.Hits` was left out from every start point, and a module that takes its MEMBER from an INCLUDEd file now sees its program's global objects. [#876](https://github.com/msarson/Clarion-Extension/pull/876) @geircodes
- **Dot completion offers the members hover and Go to Definition find.** After `SELF.G.` for an inline GROUP, or a dot after a typed GROUP or QUEUE, the list was empty or short. Completion now walks the same owners as hover and F12. [#875](https://github.com/msarson/Clarion-Extension/pull/875) @geircodes
- **Find All References keeps a class member apart from a same-named field of the class's inline GROUP.** References on either one listed the other's uses too, so a rename changed both. [#877](https://github.com/msarson/Clarion-Extension/pull/877) [#846](https://github.com/msarson/Clarion-Extension/issues/846) @geircodes
- **Find All References from a field's declaration lists only that field's accesses.** When two structures declare a field with the same name, references from one declaration listed accesses of the other. An access whose owner cannot be resolved is still kept, so a rename misses no use. [#886](https://github.com/msarson/Clarion-Extension/pull/886) @geircodes
- **Find All References on a field of a PRE() structure lists only that field.** It listed every word spelled like the field, in any case, such as another procedure's parameter or local. Such a field is only reached as `Pre:Field` or `Group.Field`. [#845](https://github.com/msarson/Clarion-Extension/issues/845)
- **A word CODE or DATA that is not a section marker no longer upsets the Structure view.** A method with a parameter named `code` hid every method declared after it in its CLASS. After `data = 1` in a routine's code, the following statements were listed as variables and code after the next EXIT was shaded as unreachable. Only a CODE or DATA alone on its line starts a section. [#865](https://github.com/msarson/Clarion-Extension/issues/865)
- **Find All References on a parameter works from a method implementation's header.** On `Cls.Fetch PROCEDURE(LONG answer)` it returned nothing for `answer`, though it found the parameter from its use in the body. [#844](https://github.com/msarson/Clarion-Extension/issues/844)

#### Diagnostics

- **A field or variable labelled Code or Data is no longer taken for the CODE or DATA statement.** A VIEW that projected such a field, `PROJECT(PRL:Code)`, was warned that it is not a field on its FILE, and a procedure's local `Code` variable could move where its code section was thought to start. Only a CODE or DATA alone on its line now counts as the statement. [#855](https://github.com/msarson/Clarion-Extension/issues/855)
- **A prototype continued with `|` is checked for a missing RETURN.** A procedure or method whose prototype or implementation header runs over several lines was skipped by the warning that it declares a return type but returns nothing, as was one with no parameter list, `Foo PROCEDURE,LONG`. Go to Definition on an overloaded procedure also matched a continued overload by its first line only, and could open the wrong one. [#853](https://github.com/msarson/Clarion-Extension/issues/853)
- **A statement that assigns to a variable called Data no longer ends the code section.** After `data = ''` in a procedure, every later LOOP and IF lost its structure and each BREAK or CYCLE in such a LOOP was warned as outside a LOOP. [#861](https://github.com/msarson/Clarion-Extension/pull/861) @geircodes
- **A COMPILE or OMIT block ends where the compiler ends it.** A terminator in a comment, such as `!'*Debug*'`, did not close the block, so with the switch off every later INCLUDE counted as not compiled and its classes were reported missing. A block that is skipped now ends at any line containing its terminator. A block that is compiled ends at one outside a string, as Clarion 11.1 and 12 read it. [#860](https://github.com/msarson/Clarion-Extension/pull/860) @geircodes
- **Code inside a COMPILE or OMIT block that does not compile is not checked.** With a project switch off, a module's code under that switch was still warned about, for example for a class whose INCLUDE sits under the same switch. A block whose condition cannot be decided is still checked. [#866](https://github.com/msarson/Clarion-Extension/pull/866) @geircodes

#### Performance

- **Find All References on a field of a structure is about twice as fast.** Each module it searched read the same INCLUDE files from disk again, and each searched file was tokenized twice. An access whose owner cannot be resolved is now listed from the field's uses as well as from its declaration, so a rename misses no use. [#890](https://github.com/msarson/Clarion-Extension/issues/890)

#### Configuration and build

- **The project page sets or clears a source's Generated mark.** The Sources tab's Generated column is now a checkbox. A hand-written module left marked as generated, which Rename refuses, no longer needs the .cwproj edited by hand. [#880](https://github.com/msarson/Clarion-Extension/issues/880)
- **Add Source File, Add Module and Remove Source File in the Solution view change only the file's own line in the .cwproj.** They rewrote the whole project file, dropping its BOM, changing its line endings and adding an XML declaration, and Add Source File marked the new hand-written file as generated. [#885](https://github.com/msarson/Clarion-Extension/issues/885)
- **The build compiles with the Clarion version chosen for the solution.** It named the settings folder and the version's bin but not the version itself, so with two versions registered on one bin, MSBuild could build with a different one from the version used for navigation and diagnostics. The chosen version is now passed when the properties file registers it for the bin being built with. [#863](https://github.com/msarson/Clarion-Extension/issues/863)

---

### [1.0.10] - 2026-11-03

![44 fixes](https://img.shields.io/badge/fixes-44-1f6feb?style=flat-square) ![19 new](https://img.shields.io/badge/new-19-2da44e?style=flat-square)

Sixty-three changes. Projects and solutions have property pages like the Clarion IDE's, New Solution builds projects from the programs already in a folder, a legacy .prj included, and COMPILE and OMIT blocks are decided by the equates and project defines in force. Prototypes continued with `|`, LIKE declarations and the attributes of CLASS, QUEUE and variable lines now read correctly in hover, the Outline and the diagnostics, and TXA files are highlighted. Contributions from [@geircodes](https://github.com/geircodes).

#### Navigation and hover

- **YIELD, COMMIT, TODAY and other built-ins written without parentheses are no longer called constants.** Clarion calls a built-in that needs no arguments without parentheses, and the hover captioned every such word "Built-in constant"; it now shows the built-in's own card, as a statement when it returns nothing (YIELD, COMMIT, HALT) and as a function when it returns a value (TODAY, ERRORCODE). The DATE entry described the DATE data type and now describes `DATE(month, day, year)`. [#784](https://github.com/msarson/Clarion-Extension/issues/784)
- **A MAP prototype continued onto a second line with `|` is one entry in the Structure view.** The continuation was read as a new declaration, so `EXPORT,NAME('x')` on the second line appeared as a procedure called EXPORT. [#790](https://github.com/msarson/Clarion-Extension/issues/790)
- **An indented MAP prototype keeps its whole label in the Structure view.** A label with two colons, such as `XL:Column:S`, was shown as `S` when the prototype was indented. [#789](https://github.com/msarson/Clarion-Extension/issues/789)
- **The attributes of a MAP prototype have hover cards, and NAME says what it means there.** NAME on a prototype showed the card for the `NAME(file)` function, and PROC, DLL, RAW, C and PASCAL showed nothing; NAME now explains the external name the linker uses, and the others show their own cards. [#791](https://github.com/msarson/Clarion-Extension/issues/791)
- **BAND, BOR, BXOR and BSHIFT hover as built-in functions.** Their cards called them operators and showed `expr1 BAND expr2`; they now show the built-in function card, `BAND(value, mask)`, `BOR(value, mask)`, `BXOR(value, mask)` and `BSHIFT(value, count)`. [#798](https://github.com/msarson/Clarion-Extension/issues/798)
- **An INCLUDE in a COMPILE or OMIT block that does not compile is no longer followed.** A block is decided from the EQUATEs before it, including those of an earlier INCLUDE such as a version file, and from PRAGMA defines; one whose switch is not known is followed as before. Version-specific declarations chosen this way now resolve to the version actually compiled, and the file name of an INCLUDE that is not followed still opens with F12 or Ctrl+click. [#807](https://github.com/msarson/Clarion-Extension/issues/807)
- **A COMPILE or OMIT block in a project's source is decided by the project's defines.** The .cwproj's conditional switches for the active configuration, a legacy .prj's `#pragma define` and a source's own `/define` now count, when every project that compiles the file agrees; a header shared by several projects is still followed as before. [#812](https://github.com/msarson/Clarion-Extension/issues/812)
- **A prototype whose label stands alone on its line keeps its name in the Structure view.** A long label continued with `|` and `PROCEDURE` on the next line showed as an entry named `|`. [#804](https://github.com/msarson/Clarion-Extension/issues/804)
- **Go to Implementation from a call finds a procedure prototyped behind an extra INCLUDE.** When the file included in the global data only included the one holding the MAP, the call went unresolved although Go to Definition found the prototype. [#809](https://github.com/msarson/Clarion-Extension/issues/809)
- **The INTERFACE card shows a parent interface and COM.** The syntax now reads `INTERFACE([parentinterface]) [,TYPE] [,COM]`, and the card no longer says every method must be implemented: a derived class that re-implements its parent's interface may leave methods to the parent. [#797](https://github.com/msarson/Clarion-Extension/issues/797)
- **Signature help for a class method shows which parameters can be omitted.** An omittable parameter lost its `<...>` and a default value its `=1`, so `<*InfoGroup pInfo>, LONG pMode=1` read as two required arguments; both now show as declared, for procedures too. [#813](https://github.com/msarson/Clarion-Extension/pull/813) @geircodes
- **Completion offers what a module's own INCLUDE declares.** A MEMBER module that INCLUDEs a header before its first procedure can use the header's types and globals, but completion only followed the PROGRAM's INCLUDEs, so typing the start of such a type offered nothing. A class's properties are also no longer offered as globals by name. [#814](https://github.com/msarson/Clarion-Extension/pull/814) @geircodes
- **The parameters of a prototype continued with `|` are not Outline entries.** A parameter typed with a colon name, such as `*HTTP:Query request` on a continuation line, appeared in the Outline as an entry called `Query request`. `MODULE('')` showed as `MODULE(""")`. [#818](https://github.com/msarson/Clarion-Extension/issues/818)
- **A type with a colon is shown whole in the Outline.** `session &HTTP:Session` showed as `session &HTTP`, and a generated `&Queue:Browse:1` as `&Queue1`. A variable declared with a colon type such as `Q:Type` now appears at all. [#819](https://github.com/msarson/Clarion-Extension/issues/819)
- **The parameters of a MAP prototype written without PROCEDURE are not Outline entries.** In `InternetCloseHandle (HINTERNET handle),BOOL,PASCAL`, a parameter of a user-defined type showed as an entry called `HINTERNET handle)`. [#840](https://github.com/msarson/Clarion-Extension/issues/840)
- **A variable declared with LIKE appears in the Outline.** A declaration such as `QTDAmount LIKE(Amount)` was missing from global data, a GROUP, a CLASS and a procedure's local data; it now shows like any other variable, as `QTDAmount LIKE(Amount)`. [#826](https://github.com/msarson/Clarion-Extension/issues/826)
- **EXPORT has a hover card.** The help does not document it, so it had none: the card says it puts a procedure, CLASS, FILE or static data in the export list of the DLL being built, and notes two known compiler issues with it. A FILE's card and completion offer it too. [#842](https://github.com/msarson/Clarion-Extension/issues/842)
- **The attributes of a CLASS, a QUEUE or a variable have hover cards.** On those lines most attributes (LINK, DLL, EXTERNAL, STATIC, PRE, BINDABLE) showed nothing, and THREAD showed the card for the THREAD() function; each now shows its attribute card. An attribute card no longer ends with an empty Property Equate line. [#843](https://github.com/msarson/Clarion-Extension/issues/843)
- **A label named like an attribute keeps its own card.** A parameter called `Password` in a CLASS method's prototype showed the PASSWORD attribute card, and so did most other attribute names; a parameter called `Key` showed the KEY card, and a field called `Hide` the HIDE card. Attribute cards now show only where an attribute is written. [#820](https://github.com/msarson/Clarion-Extension/issues/820)
- **The PROP:VLBval and PROP:VLBproc cards are complete.** They stopped where the help went on to list the procedure's parameters; 15 other runtime property cards that were cut the same way are complete too. [#822](https://github.com/msarson/Clarion-Extension/issues/822)
- **Runtime property cards describe their own property.** Some PROP: cards showed a line from another help page, such as `MDIChild WINDOW(...)` on PROP:AlwaysDrop or "SLIDER (declare a Slider control)" on PROP:Step, and others only a syntax line, such as PROP:At and PROP:Where; each now says what the property does. [#824](https://github.com/msarson/Clarion-Extension/issues/824)
- **PROP:Value on a control shows what it means for a control.** `?Radio{PROP:Value}` and `?Check{PROP:Value}` showed the FILE meaning; a control shows the control meaning, a FILE the FILE meaning, and both are shown when the target is not known. [#823](https://github.com/msarson/Clarion-Extension/issues/823)
- **Hover, Go to Definition and Find All References find a parameter of a header continued with `|`.** When a procedure's parameters ran over several lines, none of them, not even those on the first line, had a card or a definition; a parameter on a continued MAP or CLASS prototype line now has its card too. [#825](https://github.com/msarson/Clarion-Extension/issues/825)
- **A procedure's parameter has its card inside the procedure's ROUTINEs.** A ROUTINE sees its procedure's parameters, but hovering one there showed nothing; the card now shows it and names the procedure. [#757](https://github.com/msarson/Clarion-Extension/issues/757)
- **Completion and hover read the local GROUP the code sees.** When several procedures of a module each declare their own `Request GROUP`, typing `Request.` offered the first procedure's fields, and hover on a field only a later GROUP has showed a different card, slowly; both now use the ROUTINE's or procedure's own GROUP, else the module-level one, also for a method reached through its field (`Request.Payload.KeepOnly`). [#829](https://github.com/msarson/Clarion-Extension/pull/829), [#830](https://github.com/msarson/Clarion-Extension/pull/830), [#833](https://github.com/msarson/Clarion-Extension/pull/833) @geircodes
- **Signature help works on a chained receiver.** A call such as `Request.Payload.KeepOnly(` or `SELF.Order.Add(` showed no parameter list, though hover found the method; the receiver chain is now walked as hover and Go to Definition walk it. [#832](https://github.com/msarson/Clarion-Extension/pull/832) @geircodes
- **A local class's methods see their procedure's GROUP.** In `ThisWindow.Init` and the other methods of a class declared in a procedure, `Request.` offered the first procedure's fields and hover showed the fallback card; they now read that procedure's own GROUP. Where only another procedure declares the label, the module's own or INCLUDEd declaration answers. [#831](https://github.com/msarson/Clarion-Extension/issues/831)
- **BREAK and CYCLE show the LOOP or ACCEPT they act on.** Hovering one names the loop it leaves or restarts, labelled or innermost, with a link to its opening line, and for BREAK the END, period, UNTIL or WHILE that execution continues after. [#836](https://github.com/msarson/Clarion-Extension/pull/836) @geircodes
- **A call to a procedure prototyped in a file INCLUDEd in the MAP resolves without a MODULE block.** For a bare `Worker PROCEDURE` in such a file, hover linked only the prototype, Go to Definition went to the procedure, Go to Implementation found nothing and the call was reported as unresolved; all four now treat it as a prototype of the module whose MAP includes it, or of the MEMBER parent. [#837](https://github.com/msarson/Clarion-Extension/pull/837) @geircodes
- **Find All References on a parameter no longer lists the tail of its type.** For a parameter declared `*HTTP:Answer answer`, the `Answer` of the type name was listed as a reference to `answer`, on a one-line header as on a continued one. [#827](https://github.com/msarson/Clarion-Extension/issues/827)

#### Diagnostics

- **An implementation that names its parameters without their types no longer mismatches its MAP prototype.** Clarion allows `Test PROCEDURE (q)` for the prototype `Test (LONG)`: in a procedure's definition a parameter's type is optional and its label required. Both sides were flagged as a signature mismatch; a parameter of another type, or a different count, still is. [#793](https://github.com/msarson/Clarion-Extension/issues/793)
- **An interface method whose prototype spans several lines is no longer reported as not implemented.** Its parameters were counted from the first line only, so an implementation with the full list never matched; a label continued onto the next line was read as `|`. [#805](https://github.com/msarson/Clarion-Extension/issues/805)
- **A misspelt attribute on a declaration is reported.** A word in attribute position that is not a Clarion attribute, such as IMPLUMENTS on a CLASS or a typo on a variable or a window control, gets the compiler's "Unknown attribute" warning. EXPORT, which the compiler accepts though the help does not document it, is not reported on a CLASS, a FILE or anywhere else it applies. [#806](https://github.com/msarson/Clarion-Extension/issues/806), [#839](https://github.com/msarson/Clarion-Extension/issues/839), [#842](https://github.com/msarson/Clarion-Extension/issues/842)
- **A class implementing a derived interface is warned when it leaves out an inherited method.** For `IChild INTERFACE(IParent)`, the methods IChild inherits must also be implemented, as `Class.IChild.Method`; the check counted only IChild's own methods. [#797](https://github.com/msarson/Clarion-Extension/issues/797)
- **A RETURN on one branch of an EXECUTE no longer greys out the branches after it.** Each statement of an EXECUTE, or a BEGIN ... END block, is its own branch and only one runs, so the next one is still reachable. [#808](https://github.com/msarson/Clarion-Extension/issues/808)
- **A MEMO or BLOB in a VIEW's PROJECT is not reported as a missing field.** A MEMO or BLOB is declared in the FILE before its RECORD, and only the RECORD's fields were counted; a field the FILE does not have is still reported. [#817](https://github.com/msarson/Clarion-Extension/issues/817)
- **A parameter named like a structure no longer opens one.** In a prototype continued with `|`, a parameter called `option` (or GROUP, QUEUE, MENU and the like) opened an OPTION structure, so the MAP was reported as having no END and the MODULE's END was said to close OPTION. [#821](https://github.com/msarson/Clarion-Extension/issues/821)
- **An implemented interface method is no longer reported as missing when its header spans several lines or it is named Data or Code.** The implementation's parameters were counted from its first line only, and `Class.Interface.Data PROCEDURE` was read as a DATA section rather than a method. [#834](https://github.com/msarson/Clarion-Extension/issues/834)
- **A MAP prototype or implementation continued with `|` is checked against the whole signature.** Each side was read from its first line only, so a continued signature had no parameters: a matching pair was flagged as a mismatch, a real mismatch after the break went unreported, and a `,DLL` on the continuation line was missed. [#851](https://github.com/msarson/Clarion-Extension/pull/851) @geircodes

#### Syntax

- **TXA files are highlighted.** A new Clarion TXA language colours an exported application's section headers, prompt lines, embed points with their `WHEN` keys and priorities, the header keywords and the string escapes; embedded code, local data and window and report structures keep the Clarion colours. A `files.associations` setting that maps `*.txa` to `clarion` still applies, and keeps the Clarion colours. [#852](https://github.com/msarson/Clarion-Extension/issues/852)
- **The file-handling built-ins are coloured alike.** STREAM, EMPTY, PACK, BUFFER, SKIP, APPEND, RELEASE, WATCH, LOGOUT, COMMIT and ROLLBACK took the function colour while FLUSH, OPEN, CLOSE and SET took the keyword colour; they now all share the keyword colour. [#799](https://github.com/msarson/Clarion-Extension/issues/799)

#### Configuration and build

- **A project's options open as the Clarion IDE's pages.** Project Properties (a click on a project in the Solution View, a `.cwproj` in the Explorer, or Open With…) shows Application, Compiling, Debug and Build Events for a configuration, with each value marked as applying to all configurations or that one, and offers only the options the installation's build understands. A Sources tab lists the compiled sources, project references, file drivers and libraries, and adds or removes them. Changes are ordinary edits to the `.cwproj`, undone and saved like any other, and its XML is one click away. [#792](https://github.com/msarson/Clarion-Extension/issues/792)
- **A solution's settings are on one page.** Solution Properties (a click on the solution in the Solution View, or its gear) shows the Clarion installation, compiler version, configuration and startup project, each project's type, references and export file, and the build log, run and file graph settings; changes apply at once. [#792](https://github.com/msarson/Clarion-Extension/issues/792)
- **Solution Properties adds projects to the solution.** New project makes one in the solution's folder, an EXE or a DLL with its main source file and, for a DLL, its export file; Add an existing project adds a .cwproj from disk. The project is added to the .sln for every configuration, and the rest of the file is left as it was. [#795](https://github.com/msarson/Clarion-Extension/issues/795)
- **A new project can go in a sub-folder of the solution.** New project takes an optional folder below the solution's folder, such as `Libs\Orders`, and makes it when it is missing. Such a project reads the redirection file in its own folder, not one beside the .sln, and the add warns when that applies. [#796](https://github.com/msarson/Clarion-Extension/issues/796)
- **The property pages show where each project is.** Solution Properties shows each project's path from the solution's folder under its name, and Project Properties shows the project's full path the way Solution Properties shows the solution's. [#800](https://github.com/msarson/Clarion-Extension/issues/800)
- **Open Solution asks its questions on one page.** When a solution's installation, compiler version or configuration has to be chosen, Open Solution shows them together, with why it is asking, instead of a quick pick for each; a solution whose remembered choice still works opens without it. [#792](https://github.com/msarson/Clarion-Extension/issues/792)
- **New Solution asks everything on one page.** The folder (the open one, or another chosen or created there, which the window then opens), the Clarion installation, compiler version and configuration, whether to start from the programs already in the folder or a new empty program, and the name are chosen together, with no quick pick first. From the programs, the projects it would make, as EXE or DLL with their sources, references and export files, the modules to place and the possible leftovers are reviewed on the same page and created with one click. [#792](https://github.com/msarson/Clarion-Extension/issues/792)
- **The Actions pane is gone; its buttons are on the Solution View.** Build, Run, Debug and Solution Properties are on the Solution View's title bar, Build and Run, Build and Debug and Open in Clarion IDE in its `…` menu, and the pane's rows on the Solution Properties page. With no solution open, the Solution View lists Open, New and the recent solutions. [#794](https://github.com/msarson/Clarion-Extension/issues/794) [#783](https://github.com/msarson/Clarion-Extension/issues/783)
- **New Solution builds a project for each program already in the folder.** In a folder of existing sources it offers one project per PROGRAM, as an EXE or a DLL, with its modules, the library sources it calls (such as Clarion's cwutil.clw) and references to the DLLs it imports from, so they build first; it asks only about modules it cannot place or that nothing calls. A DLL's export file is found through redirection, written when the DLL marks its exports with EXPORT, and otherwise left to generating the application in the IDE. [#763](https://github.com/msarson/Clarion-Extension/issues/763) [#787](https://github.com/msarson/Clarion-Extension/issues/787)
- **The Solution View shows a project as the Clarion IDE does.** Each project lists File Drivers; Libraries, Objects and Resource Files; Projects to include; and Referenced Projects before its sources, with Add on each folder and Remove on each entry, as the IDE's menus offer them. Project Properties' Sources tab gains Projects to include. [#803](https://github.com/msarson/Clarion-Extension/issues/803)
- **Refresh Solution reads a changed .sln or .cwproj again.** A project or source added outside the extension, in the Clarion IDE or by hand, now shows after Refresh Solution; it only fetched the solution as parsed when it loaded. [#801](https://github.com/msarson/Clarion-Extension/issues/801)
- **The Solution View follows a project saved from Project Properties.** Sources added or removed on the page, and its other list edits, show in the Solution View when the .cwproj is saved; until now only reloading the solution showed them. [#810](https://github.com/msarson/Clarion-Extension/issues/810)
- **A legacy .prj or .pr under Projects to include is read.** The Clarion sources its `#compile` lines name belong to the project and show under it in the Solution View, so redirection paths relative to the project folder now resolve for them; its `#include`d files, macros and `#if` conditions are followed, and a changed .prj is read again with the solution. [#758](https://github.com/msarson/Clarion-Extension/issues/758)
- **New Solution from a folder follows a legacy .prj.** Where a .prj or .pr compiles a program, its project gets exactly the sources the .prj lists, including a shared one outside the folder, and includes the .prj so its defines still apply; nothing is guessed for it. [#811](https://github.com/msarson/Clarion-Extension/issues/811)
- **A recent solution in the folder already open loads when you pick it.** Picking it from the recent solutions selected it but never loaded it, so nothing happened. [#785](https://github.com/msarson/Clarion-Extension/issues/785)
- **A solution opened from another folder loads with the version chosen for it.** When that folder still remembered an installation that no longer works, the version chosen on the way in was ignored after the switch, and the solution loaded with the old one or not at all; the chosen one now loads and replaces it. [#792](https://github.com/msarson/Clarion-Extension/issues/792)
- **Project Properties offers the CustomDll link mode.** The Clarion IDE offers Dll, Lib and CustomDll; only the first two were listed. [#815](https://github.com/msarson/Clarion-Extension/issues/815)
- **A source can have its own pragmas.** Each source on the Sources tab has Pragmas, for its own defines and the vid, warnings, line_num, check_stack and check_index settings, stored in the .cwproj as the Clarion IDE stores them; a source's own defines also decide its COMPILE and OMIT blocks. [#816](https://github.com/msarson/Clarion-Extension/issues/816)

#### Maintenance

- **glob and minimatch are on the versions without the two security advisories.** The extension's own file matching uses glob 14 and minimatch 11, as do the test tools. The language client still needs minimatch 10, which it uses only for patterns the extension's own server registers. [#850](https://github.com/msarson/Clarion-Extension/issues/850)
- **The release runs the test suite as the dry run does, and stops if it fails.** It ran the server tests on Linux with their result ignored, where the suite cannot pass, so the 1.0.9 release showed 331 failures under a green step. The server and client suites now run on Windows first, and nothing is merged, tagged or published unless they pass; the release then ships the commit they passed on, publishing the same VSIX to the Marketplace as to GitHub, and stops if the branch or the version's tag names another commit. [#781](https://github.com/msarson/Clarion-Extension/issues/781)
- **Loading a solution no longer logs "Failed to refresh solution cache from server".** Two steps of the load fetch the solution moments apart, and the second gave up at once instead of waiting for the first, so every load reported a failure that had not happened; it now waits and reports the result. [#788](https://github.com/msarson/Clarion-Extension/issues/788)
- **The language server reads a project's file drivers, libraries and other files.** It looked for these `.cwproj` items under the wrong spelling and always found none; a project reference without a `<Name>` is now named from its path, so Find All References includes the projects that use such a DLL. [#802](https://github.com/msarson/Clarion-Extension/issues/802)

---

### [1.0.9] - 2026-10-24

![41 fixes](https://img.shields.io/badge/fixes-41-1f6feb?style=flat-square) ![8 new](https://img.shields.io/badge/new-8-2da44e?style=flat-square) ![1 performance](https://img.shields.io/badge/performance-1-8250df?style=flat-square)

Fifty changes. Hover cards for controls, for WINDOW, APPLICATION and REPORT headers and for FILE declarations list the attributes they set, flag the ones the compiler rejects, and add or remove them with a click. Solutions on custom-named Clarion versions, with redirection files named by full path, quoted paths or masks such as `ab*.inc`, now resolve their includes, and a solution opened from another folder loads the first time. Contributions from [@geircodes](https://github.com/geircodes) and [@ClarionLive](https://github.com/ClarionLive).

#### Navigation and hover

- **Hover on a global no longer shows a MAP procedure whose name merely starts with it.** Hovering `Log` showed the prototype of `LogViewer`; a MAP prototype now matches only its whole name. [#716](https://github.com/msarson/Clarion-Extension/issues/716) @ClarionLive
- **An OMIT or COMPILE terminator that starts with END no longer closes the structure around it.** A terminator line such as `END***` was read as an END, so a MAP closed early and the globals declared after it were missing from hover and Go to Definition. [#718](https://github.com/msarson/Clarion-Extension/issues/718) @ClarionLive
- **A word spelled like a control is no longer that control outside a WINDOW.** A variable such as `text` or `Button` outside a WINDOW, APPLICATION or REPORT no longer hovers as the control, and `BOX`, `LINE`, `IMAGE` and `ELLIPSE` in code now show their built-in procedure. [#722](https://github.com/msarson/Clarion-Extension/pull/722) @geircodes
- **ITEMIZE equates in library files are known by their real names.** An indented `END` now closes the block, a prefix with a colon such as `PRE(IC:RESET)` is read whole, a labelled `ITEMIZE,PRE` names its members after its label, and a member already written with the prefix is not prefixed twice. [#723](https://github.com/msarson/Clarion-Extension/pull/723), [#724](https://github.com/msarson/Clarion-Extension/pull/724) @geircodes
- **Dot completion on a FILE declared in an include lists its record fields.** `Orders.` offered only the keys and the record label when the FILE came from an INCLUDE; it now offers the fields as well. [#725](https://github.com/msarson/Clarion-Extension/pull/725) @geircodes
- **Hovering a field named through a FILE no longer shows the line under the cursor.** When a queue or group held a plain field named like a FILE, hovering `Notes` in `Widget.Notes` showed the hovered line itself; it now shows the FILE's field, where Go to Definition goes. [#726](https://github.com/msarson/Clarion-Extension/pull/726) @geircodes
- **Completion in an included file offers its PROGRAM's globals.** A class header or TYPE file included by a MEMBER module now lists the PROGRAM's prefixed dictionary fields. [#727](https://github.com/msarson/Clarion-Extension/pull/727) @geircodes
- **Hover and Go to Definition use the include file the program compiles.** A stale copy of a dictionary include left in the project folder no longer wins over the copy the program actually includes, and dot completion on a FILE lists that copy's fields too. [#728](https://github.com/msarson/Clarion-Extension/pull/728) @geircodes, [#732](https://github.com/msarson/Clarion-Extension/issues/732)
- **Go to Definition on the field of `File.Field` works when the FILE is declared in another file.** It now lands on the field inside the dictionary include, the declaration hover names. [#729](https://github.com/msarson/Clarion-Extension/pull/729) @geircodes
- **Hovering an attribute on a WINDOW header line shows its card.** It also says when the WINDOW does not accept the attribute. [#730](https://github.com/msarson/Clarion-Extension/pull/730) @geircodes
- **Hovering IF, LOOP, CASE, EXECUTE, BEGIN or ACCEPT shows what closes it.** The card links to the closing END, period, UNTIL or WHILE, says when the block is never closed, and warns when its END lines up with an enclosing block instead, which usually means a nested block is missing its END. [#734](https://github.com/msarson/Clarion-Extension/pull/734) @geircodes
- **Hovering a control on its own declaration shows the attributes it sets.** The card lists them, offers the flags the control accepts and does not set yet, and flags an attribute it does not accept. Every WINDOW and REPORT control is covered, with the lists checked against the compiler, so a control in a REPORT and a STRING with a picture are judged by what they actually accept. [#736](https://github.com/msarson/Clarion-Extension/pull/736) @geircodes, [#737](https://github.com/msarson/Clarion-Extension/issues/737)
- **Completion after a comma on a control or a WINDOW, APPLICATION or REPORT header offers only the attributes it accepts.** The list is the compiler-checked one for that control where it sits, less what the declaration already sets, and an attribute that takes a value is inserted with its brackets. [#740](https://github.com/msarson/Clarion-Extension/issues/740)
- **A click on an attribute in a control's card adds or removes it.** Under Attributes a name removes the attribute with its value, under Available it adds a flag, and under With value it adds an attribute such as TIP or AT with the cursor on its value; one undo puts the line back. The card offers only what the control accepts where it sits, and no links in a generated module, where the next generate would undo the edit. [#741](https://github.com/msarson/Clarion-Extension/pull/741) @geircodes, [#739](https://github.com/msarson/Clarion-Extension/issues/739), [#743](https://github.com/msarson/Clarion-Extension/issues/743)
- **Hovering WINDOW, APPLICATION or REPORT on its header line lists its attributes as a control card does.** The card shows the attributes the header sets, the flags it accepts and those that take a value, each one a link that adds or removes it outside a generated module, and it flags an attribute the structure does not accept. [#745](https://github.com/msarson/Clarion-Extension/pull/745) @geircodes
- **Hovering FILE, KEY, INDEX, MEMO or BLOB on its declaration lists its attributes as a control card does.** The card shows what the declaration sets, the flags it accepts and those that take a value, each one a link outside a generated module; DRIVER is never offered for removal, adding ENCRYPT or DLL brings the OWNER or EXTERNAL it needs, and removing OWNER or EXTERNAL takes ENCRYPT or DLL with it. Completion after a comma on these lines offers the same lists. [#746](https://github.com/msarson/Clarion-Extension/issues/746)
- **A variable named like a data type hovers as the variable in code.** `Key = Memo` showed the KEY and MEMO data types, and a call to `DATE(...)` showed the DATE data type rather than the built-in; in a CODE section a data type is now offered only after NEW. [#752](https://github.com/msarson/Clarion-Extension/issues/752)
- **A parameter's data type in a prototype shows its card.** Hovering `LONG` in `PROCEDURE(LONG pX)`, in a MAP, a CLASS or an implementation, showed nothing, or a variable that happened to be named `Long`. [#753](https://github.com/msarson/Clarion-Extension/issues/753)
- **Hover on a call finds a prototype in a library's own include file.** A procedure declared in a MAP inside an INC that the program includes in its global data, as a DLL usually ships its prototypes, now shows its card at the call site, as Go to Definition already did. A module whose first statement includes the file holding its MEMBER line now reaches its parent's includes as well. [#754](https://github.com/msarson/Clarion-Extension/pull/754) @geircodes
- **A parameter's card names the procedure that declares it.** The line linking to the declaration read `PROCEDURE, file:line` for every parameter; it now reads `Compute, file:line`, or `Counter.Add, …` in a method. [#755](https://github.com/msarson/Clarion-Extension/pull/755) @geircodes
- **The MEMO, BLOB, KEY and FILE data-type cards agree with the compiler, and INDEX has one.** A BLOB no longer shows a length, a MEMO's length is required, MEMO and BLOB list NAME and BINARY instead of EXTERNAL and DLL and no longer claim to sit in the RECORD, and FILE lists DLL and OEM. [#750](https://github.com/msarson/Clarion-Extension/issues/750)
- **A control with a numeric picture is read correctly.** `ENTRY(@n5)` showed as `ENTRY(@n5))` in the outline and breadcrumbs, and its card listed none of the attributes it sets: the picture took the control's closing bracket. [#744](https://github.com/msarson/Clarion-Extension/issues/744)
- **Hover and Go to Definition work on `SELF.InterfaceName`.** In a class that IMPLEMENTS an interface, `SELF.IHasProgress` names the class's own implementation of it. Hover showed nothing there and F12 went nowhere; both now go to the INTERFACE, including one an ancestor implements. [#773](https://github.com/msarson/Clarion-Extension/issues/773)
- **`SELF.InterfaceName.Method` is the interface's method.** In a class with a method of the same name, the call was checked against the class's own method and could be reported as discarding a return value; hover on it showed nothing. [#779](https://github.com/msarson/Clarion-Extension/issues/779)
- **Untyped variable-parameters keep their `*` in the outline, and `?` and `*?` have hover cards.** A prototype such as `memcpy(*?, *?, UNSIGNED),*?` showed `(?, ?, UNSIGNED), ?`, but `*?` (passed by address) and `?` (passed by value) are different types. [#772](https://github.com/msarson/Clarion-Extension/issues/772)
- **The COLOR card says what the colour is on a BOX, ELLIPSE, REGION or LINE.** On the first three it is the border colour, and on a LINE the colour of the line; the card said background colour for every control. [#777](https://github.com/msarson/Clarion-Extension/issues/777)
- **A member chain to the right of `SELF` on the same line has hover and Go to Definition.** In `SELF.List {PROP:Text} = glo.UI.Font`, the receiver of `UI` was read from the `SELF` further left, so `UI` had no hover and `Font` had neither. [#774](https://github.com/msarson/Clarion-Extension/issues/774)

#### Diagnostics

- **Code inside an OMIT block no longer pairs with the structures around it.** The structures and ENDs in the body of an unconditional OMIT block are matched on their own, so code that compiles no longer reports a CYCLE outside a LOOP or ACCEPT, or a CASE that is not terminated. [#720](https://github.com/msarson/Clarion-Extension/issues/720) @ClarionLive
- **An attribute the WINDOW does not accept is flagged on its header line.** `HIDE` or `PRE(...)` there, which the compiler rejects, went unnoticed until the build. Attributes the help lists as alternatives, such as HVSCROLL with HSCROLL, compile, so they get a hint instead. [#730](https://github.com/msarson/Clarion-Extension/pull/730) @geircodes, [#738](https://github.com/msarson/Clarion-Extension/issues/738)
- **An attribute an APPLICATION or REPORT header does not accept is flagged too.** Their header lists are now checked against the compiler, like the WINDOW's: a REPORT's ORIENT or COPIES, for example, is an unknown attribute. [#740](https://github.com/msarson/Clarion-Extension/issues/740)
- **An attribute a FILE, KEY, INDEX, MEMO or BLOB declaration does not accept is flagged.** The lists are checked against the compiler, so TYPE on a FILE or DUP on a MEMO is a warning, and so is ENCRYPT without OWNER or DLL without EXTERNAL, which the compiler rejects. [#746](https://github.com/msarson/Clarion-Extension/issues/746)
- **A parameter or prototype named like a control no longer draws an attribute warning.** In `DeclApply PROCEDURE(STRING Text),LONG,PRIVATE` the `Text` was taken for a TEXT control, so the valid `PRIVATE` read as "not applicable to TEXT", and the `BOX(...),NAME('Cla$BOX')` prototype in builtins.clw got a NAME warning. Attributes are now checked against a control only inside a WINDOW, APPLICATION or REPORT. [#759](https://github.com/msarson/Clarion-Extension/issues/759) [#760](https://github.com/msarson/Clarion-Extension/issues/760)
- **Overloads written without the PROCEDURE keyword are no longer flagged as indistinguishable.** A MAP prototype such as `memcpy(*?, *?, UNSIGNED)` was read as having no parameters, so any two overloads of it were "callable with zero arguments". The rules now match the compiler: a reference parameter, `*?` included, distinguishes an overload from a value one, while `?`, LONG and STRING by value do not. [#761](https://github.com/msarson/Clarion-Extension/issues/761)
- **A type from a nested include is no longer reported as "not included" after the include becomes reachable.** The saved list of the includes each file reaches ignored any include that could not be found, and everything it includes. When that include could be found later, after a redirection fix or because the file appeared, the old list was still used. The list is now rebuilt in both cases. [#770](https://github.com/msarson/Clarion-Extension/issues/770)
- **A call to a prototype whose parameters continue onto the next line is no longer reported as discarding a return value.** In `RegisterEXE (LONG addr, |` the `LONG` of the first parameter was read as the return type. The hover card on the call now shows the whole prototype. [#775](https://github.com/msarson/Clarion-Extension/issues/775)
- **Calls in a PROGRAM's own CODE section are checked for a discarded return value.** Once the file implemented a procedure, they were skipped. A method whose prototype continues onto the next line is also no longer reported as returning a value. [#778](https://github.com/msarson/Clarion-Extension/issues/778)
- **A CLASS's MODULE attribute on a continued line is no longer flagged.** When a CLASS declaration was continued with `|` and the next line began with `MODULE('...')`, that MODULE was read as a MODULE structure and reported "not terminated with END". [#771](https://github.com/msarson/Clarion-Extension/issues/771)

#### Performance

- **Looking up a procedure through the MAP includes no longer redoes its work for every name.** Each INCLUDE's location and each file's prototypes are worked out once instead of once per procedure, so the lookups behind call-site hover, Go to Implementation and the unresolved-call warning answer a further name in a fraction of a millisecond. [#756](https://github.com/msarson/Clarion-Extension/issues/756)

#### Configuration and build

- **A Clarion version registered under your own name is no longer called "no longer registered".** The check behind that message counted only versions named `Clarion ...`, so a solution remembering a custom-named version did not load until the version was picked again, although the version picker listed it. [#764](https://github.com/msarson/Clarion-Extension/issues/764)
- **A redirection file named by its full path is found.** A Clarion version whose Redirection File is set to a full path, rather than a file name in its bin folder, had no redirection file read at all, so shared includes, classes and equates did not resolve. [#765](https://github.com/msarson/Clarion-Extension/issues/765)
- **Quoted paths in a redirection file are read.** A directory or `{include}` path in double quotes, as the help recommends for paths with spaces, kept its quotes and was never found, and so did an `{include ... }` written with a space before the brace. [#766](https://github.com/msarson/Clarion-Extension/issues/766)
- **Redirection masks such as `ab*.inc` match.** Only masks of the form `*.inc` worked; a mask with a prefix or a `?` matched nothing, so its INCLUDE files were reported missing and couldn't be opened, and their folders were left out of reference searches. [#769](https://github.com/msarson/Clarion-Extension/issues/769)
- **The Open Solution dialog starts where your solutions are.** It opened in the folder of the file being edited, often a project's SRC sub-folder; it now starts at the current solution's folder, else the most recently opened one's, else the workspace folder. [#762](https://github.com/msarson/Clarion-Extension/issues/762)
- **A solution opens even when its settings can't be saved.** When the folder's `.vscode\settings.json` had an error, VS Code refused to save the solution's settings and the solution never opened, so no file had its project, shared includes did not resolve, and every reopen asked for the version again. The solution now opens for the session, and the warning names the settings file to fix and offers to open it. [#767](https://github.com/msarson/Clarion-Extension/issues/767)
- **A solution whose settings can't be saved is still remembered.** The extension keeps the version and configuration itself until the folder's settings file can be written again, so the folder reopens the solution on the next start and opening it again doesn't ask for them. A solution's remembered version and configuration are also no longer lost when it is reopened from the solution list or another folder. [#768](https://github.com/msarson/Clarion-Extension/issues/768)
- **A solution opened from another folder loads the first time.** Opening a solution with no folder open, or one in another folder, switched to its folder and opened it as a plain folder, with the version asked for only in a notification that was easy to miss; from another folder it could instead take the current solution's version and configuration. The version and configuration are now chosen for the solution before the switch, unless it remembers ones that still load, and it loads as the window reopens. [#780](https://github.com/msarson/Clarion-Extension/issues/780)

#### Editing

- **FILL shows a colour swatch, as COLOR does.** The same colour written twice on one line now gets a swatch at each place, not two at the first. [#776](https://github.com/msarson/Clarion-Extension/issues/776)
- **Typing END and pressing Enter no longer turns it into ENDPAGE.** Completion now offers END, BY, TO, GOTO, ROUTINE, PROGRAM and PROCEDURE as keywords, so the word as typed comes first instead of a longer one such as ENDPAGE, BYTES or TOOLBAR. Hover no longer describes BNOT, an operator Clarion does not have. [#747](https://github.com/msarson/Clarion-Extension/issues/747)
- **Signature help inside a KEY, INDEX or MEMO declaration shows that declaration.** Typing `MyKey KEY(` in a FILE showed the window control's `KEY(keycode)` attribute; it now shows the key's components, an INDEX its optional components, and a MEMO its required length. The KEY and ALRT attributes on a control describe their keycode instead of a placeholder. [#748](https://github.com/msarson/Clarion-Extension/issues/748)
- **Completion after a label inside a FILE offers only what a FILE holds there.** Before the RECORD it offers KEY, INDEX, MEMO, BLOB and RECORD, instead of the window control attribute KEY and built-ins such as KEYBOARD; KEY, INDEX and MEMO come with their brackets. [#749](https://github.com/msarson/Clarion-Extension/issues/749)

---

### [1.0.8] - 2026-10-04

**Highlights**

- Diagnostics after an edit are ready in about a third of the time in a large generated module: about 2.3 s instead of about 7 s on a 61,000-line module.
- Hover, completion and Go to Definition run ahead of the background check instead of waiting behind it.
- A discarded-return-value warning no longer keeps a variable's old type after its declaration changes.

[**→ Full details**](dev/docs-internal/changelogs/CHANGELOG-1.0.8.md)

---

### [1.0.7] - 2026-10-03

**Highlights**

- After an edit, the extension reads a module exactly as reading the whole file would, so folding, the outline, hover and diagnostics no longer work from a stale structure.
- The hover just after typing in a 61,000-line generated module went from about half a second to about 0.21 s.
- An edit re-reads only the lines it changed, and a hover on a procedure call no longer parses the module again from disk.
- The re-check after an edit lets requests in between its checks and no longer grows with the square of the module size, so a hover during it takes about 0.08 s.

[**→ Full details**](dev/docs-internal/changelogs/CHANGELOG-1.0.7.md)

---

### [1.0.6] - 2026-10-03

**Highlights**

- Hover, Go to Definition, Go to Implementation, Find All References and completion read `SELF`, `PARENT`, a procedure's own classes and chained members such as `FDB5.Q.DLB:Active` the same way, so the five features agree on what a name is.
- Build and Run follow the configuration actually in force, keep it in step with the Clarion IDE, and show it in the Clarion Tools pane; Run works with any default terminal and takes a custom command.
- An INCLUDE or MEMBER naming a file that cannot be found is an error, with a report of every file reference that does not resolve, and Problems appear for every restored tab after a restart.
- Hover stays fast in very large generated modules, including straight after an edit.
- Reported by Bill Atchison, with contributions from [@geircodes](https://github.com/geircodes).

[**→ Full details**](dev/docs-internal/changelogs/CHANGELOG-1.0.6.md)

---

### [1.0.5] - 2026-09-18

**Highlights**

- Names the extension could not resolve in a real generated application: a prefix longer than eight characters, a prototype an INCLUDE carries into a MAP, an indented prefixed prototype, and the program-wide scope of a program's MAP for Find All References.
- Find All References lists the call sites of a DLL-imported procedure, and a routine hover names the procedure the routine belongs to.
- Whitespace before the member-access dot, and a dot that ends the statement, read as the compiler reads them.
- Completion offers ROUTINE labels, and after `DO` offers only those.
- Reported by Bill Atchison, with contributions from [@geircodes](https://github.com/geircodes).

[**→ Full details**](dev/docs-internal/changelogs/CHANGELOG-1.0.5.md)

---

### [1.0.4] - 2026-09-17

**Highlights**

- Configuration you can trust: the Clarion version and build configuration actually in force win over remembered ones, stick in multi-root workspaces, reach the language server straight away, and every build states what it builds and how.
- Every diagnostic check has its own on/off setting and severity, diagnostics can be pulled by the editor, and a new opt-in check reports calls to procedures declared nowhere.
- Show Call Hierarchy, hover on END/ELSE/OF/TO naming what they belong to, and Find All References and rename reaching LINK() class files, the whole DLL family and every MEMBER module.
- Editing large modules is markedly quicker: tokenizing is about three times faster, and background checking stops as soon as you type.
- Many contributions from [@geircodes](https://github.com/geircodes).

[**→ Full details**](dev/docs-internal/changelogs/CHANGELOG-1.0.4.md)

---

### [1.0.3] - 2026-09-13

**Highlights**

- Generated code reads correctly: the MAP shapes an app generator emits, procedure names shared between an EXE and its DLLs, and the FILE, VIEW, KEY and JOIN structures underneath now hover and navigate.
- Fields resolve however they are reached: inherited through `QUEUE(Type)` or `GROUP(Type)`, through a dot or a chain on an ordinary variable, and `?Name` field equates as the control they name.
- New diagnostics settled by compiling a fixture: a PRIVATE procedure called from another module, every documented MAP prototype shape, and VIEW JOIN fields checked against the parent file.
- The last second-long cold starts on large programs are gone, and start-up work shows as progress in the status bar.
- Contributions from [@geircodes](https://github.com/geircodes) and [@ClarionLive](https://github.com/ClarionLive).

[**→ Full details**](dev/docs-internal/changelogs/CHANGELOG-1.0.3.md)

---

### [1.0.2] - 2026-09-06

**Highlights**

- Solution loads that silently degraded now report themselves: unresolved source files are counted and named in the log, the graph-status notification and the Clarion Tools panel.
- The `%THISDIR%`, `%WinUserApplicationData%` and `%WinCommonApplicationData%` redirection macros are implemented; an unrecognised macro used to be left in the path as text, failing every directory on the line.
- Hover, F12, completion and signature help stopped being defeated by ordinary Clarion: a bare local CLASS used as its own instance, a structure field’s own declaration, names colliding with keywords and built-ins, and a colon in the enclosing SELF or PARENT scope line.
- Hovering an undeclared bare word in a big generated module no longer froze for about ten seconds (10.5s to 13ms).
- Many of the navigation and diagnostic fixes were contributed by [@geircodes](https://github.com/geircodes).

[**→ Full details**](dev/docs-internal/changelogs/CHANGELOG-1.0.2.md)

---

### [1.0.1] - 2026-08-09

**Highlights**

- Find All References, F12 and rename span the DLL boundary: an exported procedure resolves from its implementation, its declaration or any call site across the program and its DLLs.
- Navigation gained GOTO and loop labels, the section name of `INCLUDE('file','section')`, and F12 from a MAP declaration to the implementation, including a multi-DLL hop.
- Startup and hover work on the real 40-project solution: the freezes during load and the cold first interaction are gone, with the declaration index and file graph persisted across sessions.
- Generated apps read correctly: the MAP shapes the templates emit, procedure names shared between an EXE and its DLLs, and `?Ctrl` completion scoped to the procedure's own window.

[**→ Full details**](dev/docs-internal/changelogs/CHANGELOG-1.0.1.md)

---

### [1.0.0] - 2026-07-11

**Highlights**

- Ground-up performance overhaul verified on a real 40-project / 3,000-file solution: indexes persisted across sessions, background work time-sliced, no event-loop freezes; hover says "still indexing" during startup instead of vanishing.
- Overload-aware navigation everywhere — F12, Ctrl+F12, hover, references and signature help pick the overload matching the call's argument types, including member, reference and cross-file arguments.
- New refactors on Ctrl+.: Surround With…, Negate Condition, Flip IF/ELSE, Introduce EQUATE, Create routine from `DO`; new diagnostic for a literal passed to a by-reference parameter; hover on INCLUDE/MODULE/MEMBER/LINK filenames shows the resolved path.
- Language client/server upgraded to LSP 8.x.

[**→ Full details**](dev/docs-internal/changelogs/CHANGELOG-1.0.0.md)

---

### [0.9.9] - 2026-07-04

**Highlights**

- Completion: qualifier completion honours the typed qualifier, dot completion shows member types inline, cross-file global-data parity for MEMBER files, wider no-solution entry-point coverage.
- Status bar: TypeScript-style initialization flow and a build/generation lifecycle.
- Resolution fixes: routine-local shadowing honoured, cross-file overloads no longer regress on a stale graph, `Self.MyQueue.` completion in derived methods, F12 on `DO RoutineName`, `CLIP(...)` hover in expressions.

[**→ Full details**](dev/docs-internal/changelogs/CHANGELOG-0.9.9.md)

---

### [0.9.8] - 2026-07-03

**Highlights**

- Documentation-only release: README and release timeline corrected for 0.9.7.

[**→ Full details**](dev/docs-internal/changelogs/CHANGELOG-0.9.8.md)

---

### [0.9.7] - 2026-07-02

**Highlights**

- Major no-solution UX and navigation improvements across completion, Quick Open, document links, references, and diagnostics.
- Large diagnostics and symbol-resolution expansion, including undeclared-variable coverage and interface/overload correctness.
- Significant cross-file reliability/performance hardening across FAR, implementation scans, and cancellation behavior.

[**→ Full details**](dev/docs-internal/changelogs/CHANGELOG-0.9.7.md)

---

### [0.9.6] - 2026-04-23

**Highlights**

- New Solution wizard and stale-solution cleanup.
- Missing INCLUDE diagnostic with a code action, missing DefineConstants diagnostic, missing Link/DLL equates code action.
- Find All References / Rename fixes; false-positive missing-include, missing-constants and `BREAK outside LOOP` diagnostics removed (#85, #86); commented-out INCLUDEs ignored.

[**→ Full details**](dev/docs-internal/changelogs/CHANGELOG-0.9.6.md)

---

### [0.9.5] - 2026-04-21

**Highlights**

- Hover documentation expanded across hundreds of built-ins: compiler directives, file I/O, data statements, graphics, OCX/OLE, registry/INI, window/event, and report band structures.
- Built-in hover narrows overloads by first-argument type; context-aware hover for `HIDE`, `DISABLE` and `TYPE`; method hover redesigned into structured sections.

[**→ Full details**](dev/docs-internal/changelogs/CHANGELOG-0.9.5.md)

---

### [0.9.4] - 2026-04-19

**Highlights**

- Hover and completion for `PROP:`, `PROPPRINT:` and `EVENT:` equates; CodeLens reference counts above procedures and classes (#72).
- Flatten continuation lines (#70), Expand Selection through structure nesting (#71), discarded-return warnings for MAP/MODULE procedures (#51).
- Fixes: INTERFACE member navigation via `&IfaceName`, reference-variable hover types, reserved keywords as labels (#69), six formatter bugs (#66), structure keywords at column 0 (#68), unreachable-code false positives (#67), diagnostics flashing on open.

[**→ Full details**](dev/docs-internal/changelogs/CHANGELOG-0.9.4.md)

---

### [0.9.3] - 2026-04-19

**Highlights**

- Diagnostics: reserved keywords used as labels, discarded return values, `BREAK`/`CYCLE` outside `LOOP`/`ACCEPT`; false-positive unreachable code after sequential `IF..RETURN..END` fixed; diagnostics no longer flash and vanish on open.
- Editing: Flatten continuation lines, Expand Selection through structure nesting, CodeLens reference counts; six formatter bugs fixed.
- Hover and completion for `PROP:`, `PROPPRINT:` and `EVENT:` equates.

[**→ Full details**](dev/docs-internal/changelogs/CHANGELOG-0.9.3.md)

---

### [0.9.2] - 2026-04-18

**Highlights**

- `StructureDeclarationIndexer` replaces the class-only indexer; CLASS index build parallelised; hot-path disk reads and the hover/F12 hang on cursor movement eliminated.
- Discarded method return values warned; F12 for procedure parameters, `LOC:`-prefixed parameters, inherited-method hover and overloaded implementations fixed; client logs routed to the VS Code Output channel.

[**→ Full details**](dev/docs-internal/changelogs/CHANGELOG-0.9.2.md)

---

### [0.9.1] - 2026-04-14

**Highlights**

- Extension bundled with esbuild; GitHub Actions moved to Node.js 24-compatible versions; `testrelease.yml` dry-run workflow added.

[**→ Full details**](dev/docs-internal/changelogs/CHANGELOG-0.9.1.md)

---

### [0.9.0] - 2026-04-14

**Highlights**

- Dot-triggered member completion for CLASS instances and `SELF`; signature help for class methods.
- Hover, F12 and Ctrl+F12 across parent/include files for equates, methods on typed variables and cross-file dot access; `MemberLocatorService` unifies dot-access resolution.
- Find All References fixes for MAP procedure calls and module-scoped symbols; ROUTINE-scoped local variable navigation.

[**→ Full details**](dev/docs-internal/changelogs/CHANGELOG-0.9.0.md)

---

### [0.8.9] - 2026-04-13
**Security Patch**

**Highlights:**
- Resolved Dependabot alerts: `serialize-javascript` RCE, `diff` DoS
- Replaced deprecated `vscode-test` with `@vscode/test-electron`

[**→ Full details**](dev/docs-internal/changelogs/CHANGELOG-0.8.9.md)

---

### [0.8.8] - 2026-04-12
**Rename Symbol, Document Highlight & Workspace Search**

**Highlights:**
- Rename Symbol (F2) — scope-aware rename across entire workspace
- Document Highlight — all occurrences highlighted on cursor
- Workspace Symbol Search (Ctrl+T) — find any procedure/class/label across solution
- Hover/F12 for local class instances inside `MethodImplementation` scopes
- `!!!` doc comments now shown in hover for local variables and classes
- FAR on CLASS labels now returns correct positions and method implementations
- `SELF.Method()` / `PARENT.Method()` Go to Implementation and hover cross-file fix

[**→ Full details**](dev/docs-internal/changelogs/CHANGELOG-0.8.8.md)

---

### [0.8.7] - 2026-03-15
**Find All References, INTERFACE Support & Hover Quality**

**Highlights:**
- Find All References (Shift+F12) — full scope-aware coverage: SELF/PARENT members, typed variables, chained chains, MAP/MODULE procedures, structure fields, interfaces, IMPLEMENTS, CLASS type names, overload filtering
- Complete Clarion INTERFACE language support — hover, F12, Ctrl+F12, references for interface methods, IMPLEMENTS(), and 3-part `Class.Interface.Method` implementations
- Hover quality overhaul — clean class type cards, class property / interface method labels, implementation body previews removed, F12/Ctrl+F12 hints suppressed when already at declaration/implementation
- Deep chained navigation — `SELF.Order.RangeList.Init` hover/F12/Ctrl+F12 at any chain depth
- Typed variable member navigation — hover, F12, Ctrl+F12, and references for `obj.Method()` patterns
- 25 new built-in function hovers; COMPILE/OMIT folding
- 597 tests passing

[**→ Full details**](dev/docs-internal/changelogs/CHANGELOG-0.8.7.md)

---

### [0.8.6] - 2026-01-12
**Cross-Project Navigation & Solution View Enhancements**

**Highlights:**
- 50-70% faster Ctrl+F12 navigation via CrossFileCache (2-4s → <100ms)
- Full support for routines with namespace prefixes (`DumpQue::SaveQState`)
- Dependency-aware build order with progress indicators
- Fixed FUNCTION declarations, procedures without parameters
- Method hover priority fix (methods named like keywords)
- Batch UpperPark commands and enhanced context menus
- All 498 tests passing

[**→ Full details**](dev/docs-internal/changelogs/CHANGELOG-0.8.6.md)

---

### [0.8.5] - 2026-01-09
**Folding Provider Fix**

**Highlights:**
- Fixed APPLICATION structures not creating folds
- Fixed nested MENU structures not folding
- Removed arbitrary indentation limits for structure recognition

[**→ Full details**](dev/docs-internal/changelogs/CHANGELOG-0.8.5.md)

---

### [0.8.4] - 2026-01-09
**Architecture Refactoring & Documentation Overhaul**

**Highlights:**
- New SymbolFinderService eliminates ~510 lines of duplicate code
- Full Clarion Template language support (.tpl/.tpw files)
- Complete documentation restructure with user-friendly guides
- Major performance improvements in MAP resolution
- Unicode quote conversion fix in Paste as Clarion String

[**→ Full details**](dev/docs-internal/changelogs/CHANGELOG-0.8.4.md)

---

### [0.8.3] - 2025-12-31
**Token Performance Optimization (Phase 1)**

**Highlights:**
- 50-60% performance improvement via DocumentStructure caching
- Parent scope index for O(1) lookups
- 15 new tests for caching infrastructure
- Foundation for incremental tokenization

**Key Changes:**
- Implemented DocumentStructure caching service
- Added parent index for fast scope lookups
- Fixed double-caching issue in SolutionManager
- All 492 tests passing

---

### [0.8.2] - 2025-12-30
**Build System Enhancements**

**Highlights:**
- Fixed build configuration persistence
- MSBuild parameter handling improvements
- Separate keyboard vs context menu build behavior
- Terminal reuse for build tasks

**Key Changes:**
- Configuration changes now save correctly
- PowerShell command escaping fixed
- Auto-migration of old-style configurations
- Improved build completion messages

---

### [0.8.0] - 2025-12-30
**Major Refactoring & Performance**

**Highlights:**
- CrossFileResolver service consolidation
- Eliminated scanning hundreds of MEMBER files
- Fast MODULE resolution
- Critical MAP resolution fixes

**Key Changes:**
- Unified cross-file navigation logic
- Fixed FUNCTION token filtering
- Improved DLL/LIB MODULE handling
- Enhanced MAP INCLUDE tracking

---

### [0.7.9] - 2025-12-29
**Navigation & Scope Analysis**

**Highlights:**
- Scope-aware F12 (Go to Definition)
- New ScopeAnalyzer service
- 29 new scope analysis tests
- Variable shadowing fixes

**Key Changes:**
- Procedure-local variables prioritized correctly
- Routine scope handling
- Module-local scope isolation
- 6 integration tests for scope-aware navigation

---

## Older Versions

### [0.7.8] - 2025-12-29
Template language syntax highlighting improvements

### [0.7.7] - 2025-12-24
Build system fixes and enhancements

### [0.7.6] - 2025-12-24
Minor bug fixes

### [0.7.5] - 2024-12-24
Performance optimizations

### [0.7.4] - 2024-12-06
Navigation improvements

### [0.7.3] - 2024-12-05
MAP resolution enhancements

### [0.7.1] - 2025-12-03
Bug fixes and stability improvements

### [0.7.0] - 2025-11-19
Initial public release

---

## Documentation

For versions **0.7.0 and newer**, see the individual changelog files in [dev/docs-internal/changelogs/](dev/docs-internal/changelogs/).

For versions **0.6.x and earlier**, see [dev/docs-internal/changelogs/CHANGELOG-HISTORICAL.md](dev/docs-internal/changelogs/CHANGELOG-HISTORICAL.md).

---

## Version Numbering

We use [Semantic Versioning](https://semver.org/):
- **Major** (x.0.0) - Breaking changes
- **Minor** (0.x.0) - New features, backwards compatible
- **Patch** (0.0.x) - Bug fixes

---

[← Back to README](README.md)

# LocalClassTest — which procedure owns a locally declared class's methods

Issue #909. The project contents index lists a class declared in a procedure's data section under that procedure, so it has to know which procedure a `Class.Method` body belongs to. The Language Reference's *CLASS (object declaration)* page says the methods of such a class (Local Derived Methods) "must be defined within the same source module as the procedure within which the CLASS is declared and must immediately follow the procedure". This project asks the compiler what it actually accepts.

`run.js` builds one small program per case with MSBuild and the Clarion targets, one at a time, and prints what built against what it expects (exit 0 when every case matches):

```
node test-programs/LocalClassTest/run.js --clarion=<Clarion install root>
```

Thirty-three builds, about a minute and a half. Run on Clarion 10 (10.0.12567) only.

## What the compiler says

- **The help's form builds**, and a local class does not have to be derived.
- **A method placed after another procedure still belongs to the procedure that declares its class.** It builds there and sees that procedure's local variables; the other procedure's locals are `Unknown identifier`. The same holds after a module-level class's method. So the compiler is looser than "must immediately follow", and a method is not owned by whatever procedure happens to be above it.
- **Two procedures may each declare a class of the same name** when each one's methods come before the next declaration. Declaring the second before the first's methods are defined gives `Label duplicated, second used` and then `Ambiguous label` on the methods.
- **`Run PROCEDURE(Loc SELF)`**, the form with a bare label and the class as a first parameter named SELF, is accepted for a local class (also after another procedure) and for a module-level one.
- **A class may be declared in a local method's data section**, and its own methods see the outer procedure's locals.
- **A module-level class and a local class may share a name** (warning `Label duplicated, second used`). A body below the procedure goes to the local class only for a method that class declares, and only the first such body: a method the local class does not declare, and a second body of one it does, are the module-level class's and do not see the procedure's locals. A module-level body placed above the procedure builds when the local class does not declare that method, and is `Ambiguous label` when it does.
- **A body for a parent's method that the local class does not declare again is refused** (`No matching prototype available`).
- **An interface method body (`Loc.IWork.Work`) goes to the class whose declaration says `IMPLEMENTS(IWork)`.** For a local class that implements it, the body sees the procedure's locals, with or without a module-level class of the same name. When only the module-level namesake implements it, the body below the procedure is that class's and does not see the locals. When both implement it the local class is refused (`Indistinguishable new prototype`), and so is a body for a local class whose parent alone implements it.
- **An interface method body needs the PROCEDURE keyword.** The help's *IMPLEMENTS* page writes its example bodies as `MyClass.MyInterface.MyProc1` followed by `CODE`; that form is refused (`Expected: PROCEDURE`).
- **A procedure's label may hold a colon** (`Fn:Co PROCEDURE`), as the help's *Declaration and Statement Labels* page says of labels in general.

Together: a method body belongs to the nearest procedure above it, in the same file, whose data section declares a class of that name with that method (one body per prototype) or, for an interface method, implementing that interface. That is the rule `scanSourceForImplementations` (`server/src/utils/ProjectContentsIndex.ts`) follows. It does not track a class declared in a method's data section, and it does not see method prototypes that a local class takes from an INCLUDE inside its body (their bodies read as not local).

## Traps

- One build at a time, and one directory per case: parallel builds collide in the linker, and a reused project returns stale object files.
- Sources must be CRLF; with LF the compiler reads the whole file as one line.
- Run it with Node directly or from PowerShell, not through Git Bash, which rewrites `/t:build`.
- A control case that must fail is included: without it a harness that never fails would prove nothing.

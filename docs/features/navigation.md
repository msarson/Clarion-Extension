# Navigation Features

[← Back to Documentation Home](../../README.md)

Master code navigation with F12, Ctrl+F12, Shift+Alt+H and hover tooltips.

## Overview

The Clarion Extension provides several ways to navigate your code:

- **Go to Definition (F12)** - Find where something is declared
- **Go to Implementation (Ctrl+F12)** - See the actual code
- **Find All References (Shift+F12)** - Every place a name is used
- **Call Hierarchy (Shift+Alt+H)** - Who calls this, and what it calls
- **Hover Tooltips** - Preview without leaving your current file

All navigation features are **scope-aware** and work across files in your solution.

---

## Go to Definition (F12)

**What it does:** Jumps to where a symbol is declared or defined, with the declared name selected — a procedure, a method's `Class.Method` label, a CLASS member, a variable, an equate, a class or interface.

### Supported Symbols

#### Procedures
- Click on any procedure call
- Press **F12**
- Jump to:
  - MAP declaration (if it's a mapped procedure)
  - PROCEDURE line (if it's a local procedure)

**Example:**
```clarion
  MyProcedure()  ! ← F12 here jumps to MAP or PROCEDURE declaration
```

---

#### Variables
- Click on any variable
- Press **F12**
- Jump to its declaration in the DATA section or parameter list

**Scope-aware:** Correctly prioritizes local variables over globals with the same name.

**Example:**
```clarion
MyProc PROCEDURE
MyVar    LONG  ! ← F12 on MyVar usage jumps here
  CODE
    MyVar = 10   ! ← F12 here
```

---

#### Include Files
- Click on the filename in an INCLUDE statement
- Press **F12**
- The included file opens

**Example:**
```clarion
  INCLUDE('MyFile.inc')  ! ← F12 opens MyFile.inc
```

**Bonus - SECTION support:**
```clarion
  INCLUDE('MyFile.inc', 'MySection')  ! ← F12 jumps to MySection CODE
```

---

#### Modules & Members
- Click on MODULE attribute in CLASS declaration
- Press **F12**
- Opens the `.clw` implementation file

**Example:**
```clarion
MyClass CLASS,MODULE('MyClass.clw')  ! ← F12 opens MyClass.clw
```

**Reverse lookup:** From MEMBER file back to parent MODULE:
- Press **F12** on `MEMBER('MyClass')` to jump back to CLASS declaration

---

#### Methods
- Click on method name (in call or declaration)
- Press **F12**
- Jump to method declaration in CLASS

**Method overload support:** Resolves to the correct overload based on parameters.

**Example:**
```clarion
  MyObj.MyMethod('test')  ! ← F12 jumps to correct MyMethod(STRING) declaration
```

---

#### Class Members
- Click on a class member access (e.g., `MyObj.Property`)
- Press **F12**
- Jump to the member declaration in the CLASS

---

#### Types and Parent Classes
- Click on a type name inside `CLASS(Parent)`, `QUEUE(Type)`, `GROUP(Type)`, `INTERFACE(Type)`, `LIKE(Type)` or `IMPLEMENTS(Interface)`
- Press **F12** (or hover for the type's card)
- Jump to the declaration, whether it is in an included file or in the same file

**`SELF` and `PARENT`:** F12 on a bare `SELF` goes to the class the method belongs to; on `PARENT`, to its parent class.

---

#### Group Prefix Variables
- Works with prefixed variable access
- Handles both `.` and `:` syntax

**Example:**
```clarion
MyGroup GROUP,PRE(Grp)
Field     LONG
        END

  CODE
    Grp:Field = 10    ! ← F12 jumps to Field declaration
    MyGroup.Field = 5 ! ← F12 also works here
```

---

## Go to Implementation (Ctrl+F12)

**What it does:** Jumps to the actual implementation/code (not just the declaration).

### Supported Symbols

#### MAP Declarations → Procedure Implementation
- Click on a procedure in a MAP
- Press **Ctrl+F12**
- Jump to the PROCEDURE implementation

**Example:**
```clarion
  MAP
    MyProc()  ! ← Ctrl+F12 here
  END

! ... later in file or another file ...

MyProc PROCEDURE  ! ← Jumps here
  CODE
    ! Implementation
```

---

#### Procedure Calls → Implementation
- Click on any procedure call
- Press **Ctrl+F12**
- Jump to the PROCEDURE implementation (not MAP)

**Example:**
```clarion
  MyProc()  ! ← Ctrl+F12 jumps to PROCEDURE implementation
```

---

#### Method Declarations → Implementation
- Click on method name in CLASS declaration
- Press **Ctrl+F12**
- Jump to method implementation in MODULE file

**Example:**
```clarion
! In MyClass.inc:
MyClass CLASS,MODULE('MyClass.clw')
MyMethod  PROCEDURE()  ! ← Ctrl+F12 here
        END

! Jumps to MyClass.clw:
MyClass.MyMethod PROCEDURE
  CODE
    ! Implementation
```

---

#### MODULE → Source File
- Click on MODULE statement
- Press **Ctrl+F12**
- Opens the source file

**Example:**
```clarion
  MAP
    MODULE('MyLib.dll')
      MyFunc(), NAME('_MyFunc')  ! ← Ctrl+F12 finds MyLib source
    END
  END
```

**Cross-project support:** Automatically finds source files for DLLs/LIBs across your solution.

---

## Hover Tooltips

**What it does:** Shows documentation, signatures, and previews without leaving your current file.

### Hover Over Procedures

**Shows:**
- MAP declaration
- Implementation preview (first 10 lines)
- File location

**Example:**
Hover over a procedure call to see both its declaration and implementation context.

---

### Hover Over Variables

**Shows:**
- Variable type and declaration
- Scope (global, procedure-local, routine-local)
- File location

**Example:**
```clarion
MyVar  STRING(100)  ! Hover here

Shows:
---
Local procedure variable: MyVar
Type: STRING(100)
File: MyApp.clw (Line 45)
---
```

---

### Hover Over Built-in Functions

**Shows:**
- Function signature
- Parameter descriptions
- Return type
- Usage examples

**Example:**
Hover over `SUB` to see:
```
SUB(string, start, <length>)

Returns a substring from a string.

Parameters:
  string - Source string
  start  - Starting position (1-based)
  length - Number of characters (optional)

Returns: STRING
```

---

### Hover Over Includes

**Shows:**
- File preview (first 20 lines)
- Full file path

**SECTION support:** If INCLUDE specifies a SECTION, shows only that section content.

**Example:**
```clarion
  INCLUDE('MyFile.inc', 'MySection')  ! Hover shows MySection content
```

---

### Hover Over Methods

**Shows:**
- Method signature
- Parameter types
- Implementation preview
- File location

**Overload support:** Shows all overloaded versions if multiple exist.

---

### Hover Over a Terminator or a Branch Keyword

Clarion keywords that only mean something in context say what that context is, and link back to it.

- **`END`** — names the structure it closes, with its label and line, and a link to open it.
- **A period** — the same, for the `.` form of a terminator, including the period that ends a one-line structure.
- **`ELSE`, `ELSIF`, `OF`, `OROF`** — name the `IF` or `CASE` they belong to.

**Example:**
```clarion
  IF Customer:Status = 'A'    ! ← the hover on END points back to this line
    DoSomething()
  ELSE                        ! ← hover says "part of IF on line 1"
    DoSomethingElse()
  END                         ! ← hover says "closes IF (line 1)"
```

This is most useful in deeply nested generated code, where the structure a terminator closes is hundreds of lines above it.

---

## CodeLens — Inline Reference Counts

A `N references` count appears above every procedure, method, CLASS declaration, and ROUTINE label.
- Counts are **exact** — each lens runs a real scoped Find-All-References in the background. On very large solutions a lens may briefly show a `~` estimate (word-occurrence based) until the exact count replaces it automatically.
- Click the lens to open the References panel — results come straight from the same cache, so they appear instantly
- Dead code (0 references) is immediately visible
- Routine lenses are exact from the first paint (a routine's references are procedure-scoped and same-file)
- Requires solution to be open for cross-file counts
- Disable with `clarion.referencesCodeLens.enabled` if you prefer no lenses

---

## Find All References (Shift+F12)

- Press **Shift+F12** on any symbol to find all usages
- Scope-aware: the candidate file set derives from where the symbol is *visible* — a procedure-local stays in its file, a MEMBER-module symbol in its module, an app-global across that app's MEMBER family — rather than blind whole-solution scans
- **Overload-aware**: on an overloaded procedure/method, only the matching overload's declaration, implementation, and call sites are returned (calls are classified by argument types; ambiguous calls stay included for rename safety)
- **Routines**: works from a `ROUTINE` label or any `DO` site — returns the label plus every `DO` in the owning procedure, including generated `::` names (`Menu::MENUBAR1`); same-named routines in other procedures are excluded
- **Module-callout procedures**: from the implementation of a procedure declared via a `MODULE('impl.clw')` INC that consumer modules INCLUDE into their MAPs, references reach every including module
- **Class methods**: from a method of a class a PROGRAM uses, references reach every module of that program, not just the one you started in
- **Types**: a type named inside a CLASS body — a member declared `LIKE(SomeGroup)`, a `,TYPE` reference — counts as a reference to that type
- **Prototype parameters**: `*ClassName` and `ClassName` parameters in a prototype are both found (Clarion passes a complex type by reference whether or not the `*` is written)
- **INCLUDE lines**: from an `INCLUDE('file.inc')` line, references list every file that includes it
- **Include files a PROGRAM reaches**: the candidate set follows the include closure, so a symbol declared in an `.inc` is found wherever that `.inc` is pulled in
- Occurrences inside `OMIT` blocks are listed, the same places Rename edits — other build configurations may compile that code
- Works for procedures, classes, variables, methods, type names in declarations
- Results grouped by file with line previews

---

## Call Hierarchy (Shift+Alt+H)

**What it does:** Shows who calls a procedure and what it calls, as a tree you can expand in either direction.

- Works on **procedures, class methods and routines**
- **Incoming calls** — every call site, expandable to that caller's own callers
- **Outgoing calls** — every call the body makes, expandable downwards
- Uses the same scoped resolution as Find All References, so overloads, routines and DLL-boundary calls behave the same way
- Also available from the editor context menu as **Show Call Hierarchy**

Useful before a refactor ("what breaks if I change this signature?") and when reading unfamiliar generated code from the entry point downwards.

---

## Routines

Routines are first-class navigation symbols:
- **Hover** a `DO` site or the `ROUTINE` label — shows the full routine name (including `::` names) with a source preview
- **F12** from a `DO` site jumps to the `ROUTINE` label
- **Ctrl+F12** works from `DO` sites *and* on the label itself (a routine's declaration is its implementation)
- **Shift+F12 / CodeLens** list the label + every `DO` site in the owning procedure
- Scoping follows the language: routine labels are procedure-local and legally repeat across procedures — navigation never crosses into another procedure's same-named routine, and a `DO` inside a local derived method resolves through its declaring procedure's routines

---

## Rename Symbol (F2)

- Press **F2** on any user-defined symbol to rename it across the whole workspace
- Scope-aware: only renames symbols in the correct scope
- Overload-aware: renaming one overload leaves the others' call sites untouched
- Occurrences inside `OMIT` blocks **are** renamed — other build configurations may compile that code
- Protects library/read-only `.inc` files from modification
- Validates cursor position before opening the rename dialog

---

## Document Highlight

- Click on a symbol to highlight all its occurrences in the current file
- Useful for quickly seeing all uses without opening the References panel

---

## INTERFACE Support

- Hover, F12, Ctrl+F12, and Find All References work on interface methods
- Supports `IMPLEMENTS()` declarations
- Resolves 3-part `Class.Interface.Method` implementations
- Navigate from interface method declaration to all class implementations

---

## LIKE(TypeName) Chain Navigation

- `SELF.OrigWin.Maximized` where `OrigWin` is declared `LIKE(WindowPositionGroup)` navigates correctly to the `Maximized` field in the GROUP
- Colon-qualified names such as `LIKE(PYA:RECORD)` are also supported

---

## Navigation Tips

### Breadcrumb Navigation
- Use the breadcrumb trail at the top of the editor
- Click to jump to different parts of your code structure

### Go Back / Go Forward
- After using F12, press `Alt+←` to go back
- Press `Alt+→` to go forward
- Navigate your jump history easily

### Peek Definition (Alt+F12)
- Shows definition in a popup without leaving your current location
- Great for quick lookups

### Symbol Search (Ctrl+T)
- Search for any symbol across your solution
- Type the name and jump to it

---

## Scope-Aware Navigation

**The extension understands Clarion scope rules:**

### Variable Scope Priority
1. **Procedure-local variables** (current procedure DATA section)
2. **Routine-local variables** (routine DATA section)
3. **Module-local variables** (MODULE's DATA section)
4. **Global variables** (file-level DATA section)

**Example:**
```clarion
MyVar  LONG  ! Global

MyProc PROCEDURE
MyVar    STRING(10)  ! Local (shadows global)
  CODE
    MyVar = 'test'  ! ← F12 goes to local STRING, not global LONG
```

### Which Project's Redirection Applies

In a solution with several projects, a name can resolve to more than one file — two projects with their own copy of a class in different search folders is common. Navigation resolves through **the redirection of the project that compiles the file you are in**, not the first match anywhere in the solution, so F12 from `OrderClass.clw` in project A lands in A's `OrderClass.inc` even when project B has one too. A file that no project claims falls back to a solution-wide search.

### Routine Variable Access
Variables in routines are accessible from the parent procedure.

**Example:**
```clarion
MyProc PROCEDURE
  CODE
    DO MyRoutine
    RETURN

MyRoutine ROUTINE
MyVar     LONG
  MyVar = 10  ! ← F12 finds MyVar in this routine
```

---

## Performance

Navigation is index-backed rather than search-backed, and the indexes persist between sessions.

- **MAP resolution**: direct lookup, no scanning hundreds of files
- **Parent scope lookups**: O(1) through the parent index
- **Cross-file resolution**: the declaration index and the file-relationship graph are built once and reloaded from disk on the next session
- **Candidate sets, not whole-solution scans**: a reference search starts from the files where the symbol can be visible

On a 40-project, 3,000-source solution the first navigation after opening is available in about five seconds, and navigation afterwards is immediate.

---

## Troubleshooting

### F12 Not Working

**Check:**
1. Solution opened correctly (folder containing `.sln`)
2. Symbol is within solution scope
3. File is not excluded/ignored

### Navigation Goes to Wrong Place

**Possible causes:**
1. Multiple declarations with same name (check scope)
2. Redirection files not configured correctly
3. Include paths not resolving

**Solution:**
- Use the hover tooltip to verify you're on the correct symbol
- Check that the solution's Clarion version is the one you build with — the redirection (`.red`) file it points at decides where a name resolves (**Clarion: Set Version**)
- In a multi-project solution, remember the open file's own project decides the search order (above)

### Cross-File Navigation Not Working

**Check:**
1. All files are part of the solution
2. Include paths are correct
3. Redirection files are configured

---

## Related Features

- **[Signature Help](signature-help.md)** - Parameter hints use same symbol resolution
- **[Common Tasks](../guides/common-tasks.md)** - Quick navigation recipes


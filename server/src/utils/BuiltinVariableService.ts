/**
 * BuiltinVariableService — the runtime's built-in variables TARGET, PRINTER and SYSTEM.
 *
 * Source: Clarion help, "Property Expressions" › Built-in Variables: "There are three
 * built-in variables in the Clarion for Windows runtime library: TARGET, PRINTER, and
 * SYSTEM. These are only used with the property assignment syntax to identify the target
 * in a property expression." Also SETTARGET and PRINTERDIALOG, which set TARGET and PRINTER.
 *
 * Nothing declares them, so no resolution path can find them. None of them is a reserved
 * word, though: a program may declare its own `System LONG` and write `System{PROP:Text}`.
 * Callers must therefore ask this service only after every declaration lookup has missed.
 *
 * Singleton pattern - use getInstance().
 */

export interface BuiltinVariableInfo {
    /** Canonical (upper-case) name as the help documents it. */
    name: string;
    /** Help text, lightly edited from the Clarion documentation. */
    description: string;
    /** A typical property expression on this target. */
    syntax: string;
}

const VARIABLES: BuiltinVariableInfo[] = [
    {
        name: 'TARGET',
        description:
            'Built-in property target: normally the window that currently has focus. It can also be ' +
            'set to a window in another execution thread or to the currently printing REPORT, to change ' +
            'their properties. SETTARGET and SYSTEM{PROP:Target} change what TARGET references; opening ' +
            'a window also sets it.',
        syntax: 'TARGET{PROP:Text} = \'New title\''
    },
    {
        name: 'PRINTER',
        description:
            'Built-in property target: the printer properties used by the next REPORT opened (and any ' +
            'later reports). PRINTERDIALOG returns the chosen printer in it. The PROPPRINT: equates are ' +
            'declared in PRNPROP.CLW, which must be INCLUDEd.',
        syntax: 'PRINTER{PROPPRINT:Device} = DeviceName'
    },
    {
        name: 'SYSTEM',
        description:
            'Built-in property target: global properties used by the entire application, set or ' +
            'queried through runtime properties. (As an attribute of an APPLICATION or WINDOW, SYSTEM ' +
            'adds the system menu instead.)',
        syntax: 'SYSTEM{property} = value   ! or value = SYSTEM{property}'
    }
];

export class BuiltinVariableService {
    private static instance: BuiltinVariableService | null = null;
    private readonly variables = new Map<string, BuiltinVariableInfo>();

    private constructor() {
        for (const v of VARIABLES) {
            this.variables.set(v.name, v);
        }
    }

    public static getInstance(): BuiltinVariableService {
        if (!BuiltinVariableService.instance) {
            BuiltinVariableService.instance = new BuiltinVariableService();
        }
        return BuiltinVariableService.instance;
    }

    /** Documentation card data for a built-in variable, or null. Case-insensitive, like Clarion identifiers. */
    public getVariable(name: string): BuiltinVariableInfo | null {
        return this.variables.get(name.toUpperCase()) ?? null;
    }
}

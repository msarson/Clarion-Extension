/**
 * #993, #991 — a class family declared in an include file and implemented in a MEMBER module.
 *
 *     base.inc    Base CLASS (Open VIRTUAL), Kid CLASS(Base) and Grand CLASS(Kid) (Open DERIVED),
 *                 each with the overloads Open(LONG n) and Open(*STRING s)
 *     base.clw    MEMBER: the six implementations; Kid's and Grand's call PARENT.Open(n)
 *     holder.inc  Holder and HolderKid, each with an inline GROUP member before its method
 *     holder.clw  MEMBER: their implementations
 *     bag.inc     Bag and BagKid, with methods named Queue, Group and Record (bag.clw: MEMBER)
 *     tidy.inc    Tidy and TidyKid, whose member structures end with a one-line `GROUP(T) END`,
 *                 `END ! comment` and a lone `.`, and whose class ends likewise (tidy.clw: MEMBER)
 *
 * The shapes are compiled and run on Clarion 10 and 12 (the overload pair is #989's).
 *
 * #993: Go to Definition on an implementation header looked for the class only in the module's
 * own INCLUDEs. A MEMBER module has none, so it found nothing and fell through to a word search,
 * which opened the first Open of the include from every header: Base's Open(LONG). Hover found
 * the class by another route and took its first overload. Both must open the header's own
 * class's prototype, the overload whose parameters the header repeats. Through the PROGRAM's
 * INCLUDEs a class body is read to its own END, past a GROUP member's.
 *
 * #991: Show Call Hierarchy on a method's prototype in the class body gave no item: the line
 * holds no implementation, no call and no containing procedure, and an include file has no
 * program code. It must give the item the implementation header gives, and its calls.
 *
 * #995: on the header of the second overload, Go to Implementation read `Base.Open` as a member
 * access with no arguments and opened the first overload's body; from a header it is that body
 * itself, as F12 goes to that overload's prototype. Hover on a prototype linked the first body of
 * the name, whichever overload it was on.
 */
import * as assert from 'assert';
import { Location } from 'vscode-languageserver/node';
import { setServerInitialized } from '../serverState';
import { serverSettings } from '../serverSettings';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { HoverProvider } from '../providers/HoverProvider';
import { CallHierarchyProvider } from '../providers/CallHierarchyProvider';
import { ImplementationProvider } from '../providers/ImplementationProvider';
import { MethodOverloadResolver } from '../utils/MethodOverloadResolver';
import { TokenCache } from '../TokenCache';
import { createReferencesFixture, ReferencesFixture, showLocation, Sources } from './support/referencesFixture';

const SOURCES: Sources = {
    // A redirection file, as every solution has: PARENT in a MEMBER module is resolved through it.
    'Clarion110.red': ['[Common]', '*.clw = .', '*.inc = .'],
    'app.clw': [
        '  PROGRAM',                                // 0
        "  INCLUDE('base.inc'),ONCE",               // 1
        "  INCLUDE('holder.inc'),ONCE",             // 2
        "  INCLUDE('bag.inc'),ONCE",                // 3
        "  INCLUDE('tidy.inc'),ONCE",               // 4
        '  MAP',                                    // 5
        '  END',                                    // 6
        '  CODE',                                   // 7
    ],
    'base.inc': [
        "Base      CLASS,TYPE,MODULE('base.clw'),LINK('base.clw')",            // 0
        'Open        PROCEDURE(LONG n),VIRTUAL',                               // 1
        'Open        PROCEDURE(*STRING s),VIRTUAL',                            // 2
        '          END',                                                       // 3
        "Kid       CLASS(Base),TYPE,MODULE('base.clw'),LINK('base.clw')",      // 4
        'Open        PROCEDURE(LONG n),DERIVED',                               // 5
        'Open        PROCEDURE(*STRING s),DERIVED',                            // 6
        '          END',                                                       // 7
        "Grand     CLASS(Kid),TYPE,MODULE('base.clw'),LINK('base.clw')",       // 8
        'Open        PROCEDURE(LONG n),DERIVED',                               // 9
        'Open        PROCEDURE(*STRING s),DERIVED',                            // 10
        '          END',                                                       // 11
    ],
    'base.clw': [
        "  MEMBER('app.clw')",                      // 0
        '  MAP',                                    // 1
        '  END',                                    // 2
        'Base.Open      PROCEDURE(LONG n)',         // 3
        '  CODE',                                   // 4
        'Base.Open      PROCEDURE(*STRING s)',      // 5
        '  CODE',                                   // 6
        'Kid.Open       PROCEDURE(LONG n)',         // 7
        '  CODE',                                   // 8
        '  PARENT.Open(n)',                         // 9
        'Kid.Open       PROCEDURE(*STRING s)',      // 10
        '  CODE',                                   // 11
        'Grand.Open     PROCEDURE(LONG n)',         // 12
        '  CODE',                                   // 13
        '  PARENT.Open(n)',                         // 14
        'Grand.Open     PROCEDURE(*STRING s)',      // 15
        '  CODE',                                   // 16
    ],
    'holder.inc': [
        "Holder    CLASS,TYPE,MODULE('holder.clw'),LINK('holder.clw')",        // 0
        'Pos         GROUP',                                                   // 1
        'X             LONG',                                                  // 2
        'Y             LONG',                                                  // 3
        '            END',                                                     // 4
        'Show        PROCEDURE(LONG n),VIRTUAL',                               // 5
        '          END',                                                       // 6
        "HolderKid CLASS(Holder),TYPE,MODULE('holder.clw'),LINK('holder.clw')", // 7
        'Pos2        GROUP',                                                   // 8
        'Z             LONG',                                                  // 9
        '            END',                                                     // 10
        'Show        PROCEDURE(LONG n),DERIVED',                               // 11
        '          END',                                                       // 12
    ],
    'holder.clw': [
        "  MEMBER('app.clw')",                      // 0
        '  MAP',                                    // 1
        '  END',                                    // 2
        'Holder.Show    PROCEDURE(LONG n)',         // 3
        '  CODE',                                   // 4
        '  SELF.Pos.X = n',                         // 5
        'HolderKid.Show PROCEDURE(LONG n)',         // 6
        '  CODE',                                   // 7
        '  PARENT.Show(n)',                         // 8
    ],
    // #993 review: methods named Queue, Group and Record are methods, not a structure's start.
    'bag.inc': [
        "Bag       CLASS,TYPE,MODULE('bag.clw'),LINK('bag.clw')",              // 0
        'Queue       PROCEDURE(LONG n),VIRTUAL',                               // 1
        'Group       PROCEDURE(LONG n),VIRTUAL',                               // 2
        'Record      PROCEDURE(LONG n),VIRTUAL',                               // 3
        'Show        PROCEDURE(LONG n),VIRTUAL',                               // 4
        '          END',                                                       // 5
        "BagKid    CLASS(Bag),TYPE,MODULE('bag.clw'),LINK('bag.clw')",         // 6
        'Queue       PROCEDURE(LONG n),DERIVED',                               // 7
        'Show        PROCEDURE(LONG n),DERIVED',                               // 8
        '          END',                                                       // 9
    ],
    'bag.clw': [
        "  MEMBER('app.clw')",                      // 0
        '  MAP',                                    // 1
        '  END',                                    // 2
        'Bag.Queue      PROCEDURE(LONG n)',         // 3
        '  CODE',                                   // 4
        'Bag.Group      PROCEDURE(LONG n)',         // 5
        '  CODE',                                   // 6
        'Bag.Record     PROCEDURE(LONG n)',         // 7
        '  CODE',                                   // 8
        'Bag.Show       PROCEDURE(LONG n)',         // 9
        '  CODE',                                   // 10
        'BagKid.Queue   PROCEDURE(LONG n)',         // 11
        '  CODE',                                   // 12
        'BagKid.Show    PROCEDURE(LONG n)',         // 13
        '  CODE',                                   // 14
        '  SELF.Queue(1)',                          // 15
    ],
    // #993 review: the ways a member structure ends inside a class body - a one-line GROUP closed
    // by END, END with a comment, a lone period - and a class closed by END with a comment or by
    // a period.
    'tidy.inc': [
        'PointT    GROUP,TYPE',                                                // 0
        'X           LONG',                                                    // 1
        'Y           LONG',                                                    // 2
        '          END',                                                       // 3
        "Tidy      CLASS,TYPE,MODULE('tidy.clw'),LINK('tidy.clw')",            // 4
        'Pt          GROUP(PointT) END',                                       // 5
        'Box         GROUP',                                                   // 6
        'W             LONG',                                                  // 7
        '            END ! box',                                               // 8
        'Sack        GROUP',                                                   // 9
        'N             LONG',                                                  // 10
        '            .',                                                       // 11
        'Run         PROCEDURE(LONG n),VIRTUAL',                               // 12
        '          END ! end of Tidy',                                         // 13
        "TidyKid\tclass(Tidy),TYPE,MODULE('tidy.clw'),LINK('tidy.clw')",         // 14  a tab, and lowercase
        'Pk          GROUP(PointT) END',                                       // 15
        'Crate       GROUP',                                                   // 16
        'H             LONG',                                                  // 17
        '            END ! crate',                                             // 18
        'Run         PROCEDURE(LONG n),DERIVED',                               // 19
        '          .',                                                         // 20
    ],
    'tidy.clw': [
        "  MEMBER('app.clw')",                      // 0
        '  MAP',                                    // 1
        '  END',                                    // 2
        'Tidy.Run       PROCEDURE(LONG n)',         // 3
        '  CODE',                                   // 4
        '  SELF.Box.W = n',                         // 5
        'TidyKid.Run    PROCEDURE(LONG n)',         // 6
        '  CODE',                                   // 7
        '  PARENT.Run(n)',                          // 8
    ],
};

/** Each implementation header, with the column of its method name, and its own prototype. */
const HEADERS: Array<{ file: string; line: number; character: number; prototype: string; item: string }> = [
    { file: 'base.clw', line: 3, character: 6, prototype: 'base.inc:1', item: 'Base.Open@base.clw:3' },
    { file: 'base.clw', line: 5, character: 6, prototype: 'base.inc:2', item: 'Base.Open@base.clw:5' },
    { file: 'base.clw', line: 7, character: 5, prototype: 'base.inc:5', item: 'Kid.Open@base.clw:7' },
    { file: 'base.clw', line: 10, character: 5, prototype: 'base.inc:6', item: 'Kid.Open@base.clw:10' },
    { file: 'base.clw', line: 12, character: 7, prototype: 'base.inc:9', item: 'Grand.Open@base.clw:12' },
    { file: 'base.clw', line: 15, character: 7, prototype: 'base.inc:10', item: 'Grand.Open@base.clw:15' },
    { file: 'holder.clw', line: 3, character: 8, prototype: 'holder.inc:5', item: 'Holder.Show@holder.clw:3' },
    { file: 'holder.clw', line: 6, character: 11, prototype: 'holder.inc:11', item: 'HolderKid.Show@holder.clw:6' },
    { file: 'bag.clw', line: 3, character: 5, prototype: 'bag.inc:1', item: 'Bag.Queue@bag.clw:3' },
    { file: 'bag.clw', line: 5, character: 5, prototype: 'bag.inc:2', item: 'Bag.Group@bag.clw:5' },
    { file: 'bag.clw', line: 7, character: 5, prototype: 'bag.inc:3', item: 'Bag.Record@bag.clw:7' },
    { file: 'bag.clw', line: 9, character: 5, prototype: 'bag.inc:4', item: 'Bag.Show@bag.clw:9' },
    { file: 'bag.clw', line: 11, character: 8, prototype: 'bag.inc:7', item: 'BagKid.Queue@bag.clw:11' },
    { file: 'bag.clw', line: 13, character: 8, prototype: 'bag.inc:8', item: 'BagKid.Show@bag.clw:13' },
    { file: 'tidy.clw', line: 3, character: 6, prototype: 'tidy.inc:12', item: 'Tidy.Run@tidy.clw:3' },
    { file: 'tidy.clw', line: 6, character: 9, prototype: 'tidy.inc:19', item: 'TidyKid.Run@tidy.clw:6' },
];
const where = (l: Location) => showLocation(l.uri, l.range.start.line);

suite('Derived methods implemented in a MEMBER module (#993, #991)', () => {
    let fx: ReferencesFixture;
    let savedRed: string;

    suiteSetup(async () => {
        setServerInitialized(true);
        savedRed = serverSettings.redirectionFile;
        serverSettings.redirectionFile = 'Clarion110.red';
        fx = await createReferencesFixture(SOURCES, { app: Object.keys(SOURCES).filter(f => !f.endsWith('.red')) });
    });
    suiteTeardown(async () => {
        await fx.dispose();
        serverSettings.redirectionFile = savedRed;
    });

    const definition = async (file: string, line: number, character: number): Promise<string[]> => {
        const r = await new DefinitionProvider().provideDefinition(fx.open(file), { line, character });
        return (r ? (Array.isArray(r) ? r : [r]) : []).map(l => where(l as Location));
    };
    /** The `file:line` the hover card links to (its link is 1-based), or the card when it has none. */
    const hoverTarget = async (file: string, line: number, character: number): Promise<string> => {
        const h = await new HoverProvider().provideHover(fx.open(file), { line, character });
        const text = h ? (typeof h.contents === 'string' ? h.contents : (h.contents as { value: string }).value) : '';
        const link = /\]\(([^)#]+)#L(\d+)\)/.exec(text);
        return link ? showLocation(link[1], Number(link[2]) - 1) : `no link: ${text}`;
    };
    const item = (i: { name: string; uri: string; selectionRange: Location['range'] }) => `${i.name}@${showLocation(i.uri, i.selectionRange.start.line)}`;
    const prepared = async (file: string, line: number, character: number): Promise<string[]> =>
        ((await new CallHierarchyProvider().prepare(fx.open(file), { line, character })) ?? []).map(item);

    // #993

    for (const h of HEADERS) {
        test(`F12 on the header at ${h.file}:${h.line} opens its own prototype ${h.prototype}`, async () => {
            assert.deepStrictEqual(await definition(h.file, h.line, h.character), [h.prototype]);
        });
    }

    for (const h of HEADERS) {
        test(`hover on the header at ${h.file}:${h.line} shows its own prototype ${h.prototype}`, async () => {
            assert.strictEqual(await hoverTarget(h.file, h.line, h.character), h.prototype);
        });
    }

    // #996: on the first letter of the method name, which the header named `Bag.ueue` left with no token.
    for (const h of HEADERS) {
        const first = SOURCES[h.file][h.line].indexOf('.') + 1;
        test(`F12 and hover on the first letter of the method name at ${h.file}:${h.line} give ${h.prototype}`, async () => {
            assert.deepStrictEqual(await definition(h.file, h.line, first), [h.prototype], 'F12');
            assert.strictEqual(await hoverTarget(h.file, h.line, first), h.prototype, 'hover');
        });
    }

    // #993 review: the class-body scan behind F12 and hover reads a method named Queue, Group or
    // Record as a method; taken for a structure that never closes, it skipped the rest of the body.
    // F12 reaches these through a later fallback too, so the scan is asked directly.
    /** Each header of the file, with the prototype the class-body scan finds for it, and the one it should. */
    const scanned = (file: string): { found: string[]; expected: string[] } => {
        const doc = fx.open(file);
        const tokens = TokenCache.getInstance().getTokens(doc);
        const lines = doc.getText().split(/\r?\n/);
        const headers = HEADERS.filter(h => h.file === file);
        const found = headers.map(h => {
            const [cls, method] = lines[h.line].split(/\s+/)[0].split('.');
            const d = new MethodOverloadResolver().findMethodDeclaration(cls, method, doc, tokens, 1, lines[h.line]);
            return `${cls}.${method} -> ${d ? showLocation(d.file, d.line) : 'none'}`;
        });
        return { found, expected: headers.map(h => `${h.item.split('@')[0]} -> ${h.prototype}`) };
    };

    test('the class-body scan finds the methods of a class that has methods named Queue, Group and Record', () => {
        const { found, expected } = scanned('bag.clw');
        assert.deepStrictEqual(found, expected);
    });

    test('the class-body scan reads past a one-line GROUP, END with a comment and a lone period', () => {
        const { found, expected } = scanned('tidy.clw');
        assert.deepStrictEqual(found, expected);
    });

    // #991

    for (const h of HEADERS) {
        const [file, line] = h.prototype.split(':');
        test(`call hierarchy on the prototype at ${h.prototype} gives the header's item ${h.item}`, async () => {
            assert.deepStrictEqual(await prepared(h.file, h.line, h.character), [h.item], 'from the header (control)');
            assert.deepStrictEqual(await prepared(file, Number(line), 1), [h.item], 'from the prototype');
        });
    }

    test("from Kid's prototype, the calls are those from its header: Grand.Open calls it, it calls Base.Open", async () => {
        const provider = new CallHierarchyProvider();
        for (const [file, line, character] of [['base.clw', 7, 5], ['base.inc', 5, 1]] as Array<[string, number, number]>) {
            const items = await provider.prepare(fx.open(file), { line, character });
            assert.strictEqual(items?.length, 1, `one item at ${file}:${line}`);
            const incoming = (await provider.incomingCalls(items![0])).map(c => item(c.from));
            const outgoing = (await provider.outgoingCalls(items![0])).map(c => item(c.to));
            assert.deepStrictEqual(incoming, ['Grand.Open@base.clw:12'], `incoming at ${file}:${line}`);
            assert.deepStrictEqual(outgoing, ['Base.Open@base.clw:3'], `outgoing at ${file}:${line}`);
        }
    });

    // #995

    for (const h of HEADERS) {
        test(`Go to Implementation on the header at ${h.file}:${h.line} is that body`, async () => {
            const r = await new ImplementationProvider().provideImplementation(fx.open(h.file), { line: h.line, character: h.character });
            assert.deepStrictEqual((r ? (Array.isArray(r) ? r : [r]) : []).map(l => where(l as Location)), [`${h.file}:${h.line}`]);
        });
    }

    for (const h of HEADERS) {
        const [file, line] = h.prototype.split(':');
        test(`hover on the prototype at ${h.prototype} links its own body ${h.file}:${h.line}`, async () => {
            assert.strictEqual(await hoverTarget(file, Number(line), 1), `${h.file}:${h.line}`);
        });
    }
});

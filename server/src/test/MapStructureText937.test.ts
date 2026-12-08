import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { ClarionTokenizer, Token, TokenType } from '../ClarionTokenizer';
import { mayHoldMapStructure } from '../utils/MapStructureText';
import { classifyIncludedPrototypes } from '../utils/ScopeAnalyzer';

/**
 * #937 — the text test that says whether a file is worth tokenizing for its prototypes. It may
 * say yes too often (a tokenize is spent), never no for a file whose tokens hold a prototype.
 */
const prototypesOf = (text: string): number =>
    new ClarionTokenizer(text).tokenize().filter(t => t.subType === TokenType.MapProcedure).length;

const lines = (...l: string[]) => l.join('\r\n');

suite('Text test for a file that can hold a MAP or MODULE block (#937)', () => {
    const READ: Record<string, string> = {
        'a MAP': lines('  MAP', 'One PROCEDURE(),LONG', '  END'),
        'a MAP in mixed case': lines('  Map', 'One PROCEDURE(),LONG', '  End'),
        'a MAP after a label': lines('Lbl  MAP', 'One PROCEDURE(),LONG', '     END'),
        'a MAP at the first column': lines('MAP', 'One PROCEDURE(),LONG', 'END'),
        'a MAP after a statement separator': lines('X LONG; MAP', 'One PROCEDURE(),LONG', '  END'),
        'a MAP on a line continued from the one above': lines('X LONG, |', '  MAP', 'One PROCEDURE(),LONG', '  END'),
        'a MAP with a comment after it': lines('  MAP ! the prototypes', 'One PROCEDURE(),LONG', '  END'),
        'a MAP after a string on its line': lines("X STRING('a!b'); MAP", 'One PROCEDURE(),LONG', '  END'),
        'a MODULE block with no MAP': lines("  MODULE('one.clw')", 'One PROCEDURE(),LONG', '  END'),
        'a MODULE block in mixed case': lines("  Module('one.clw')", 'One PROCEDURE(),LONG', '  End'),
        'MODULE at the start of a continuation line': lines('Sq  CLASS,TYPE, |', "      MODULE('sq.clw')", 'Side  LONG', '    END'),
    };
    const PASS_OVER: Record<string, string> = {
        'no such word': lines('Red  EQUATE(1)', 'Blue EQUATE(2)'),
        'MAP in a comment': lines('! a map of the colours', 'Red  EQUATE(1)'),
        'MAP in a comment after code': lines('Red  EQUATE(1) ! see the MAP', 'Blue EQUATE(2)'),
        'MAP in a string': lines("Title EQUATE('the MAP')"),
        'MAP as part of a longer word': lines('MapCount LONG', 'RoadMap  LONG', 'MAP_ID   EQUATE(1)'),
        'MAP as the second half of a prefixed name': lines('  CODE', '  GLO:MAP = 1'),
        'MODULE as a class attribute': lines("Sq  CLASS,MODULE('sq.clw'),TYPE", 'Side  LONG', '    END'),
        'MODULE as a class attribute after a space': lines("Sq  CLASS, MODULE('sq.clw'), TYPE", 'Side  LONG', '    END'),
        'MODULE in a comment': lines('! one MODULE per class', 'Red  EQUATE(1)'),
        'an empty file': '',
    };

    for (const [name, text] of Object.entries(READ)) {
        test(`read: ${name}`, () => assert.strictEqual(mayHoldMapStructure(text), true));
    }
    for (const [name, text] of Object.entries(PASS_OVER)) {
        test(`passed over: ${name}`, () => assert.strictEqual(mayHoldMapStructure(text), false));
    }

    test('every shape that is passed over tokenizes to no prototype', () => {
        for (const [name, text] of Object.entries(PASS_OVER)) {
            assert.strictEqual(prototypesOf(text), 0, name);
        }
    });

    test('every shape whose tokens hold a prototype is read', () => {
        const withPrototypes = Object.entries(READ).filter(([, text]) => prototypesOf(text) > 0);
        assert.ok(withPrototypes.length >= 6, 'the shapes above do hold prototypes');
        for (const [name, text] of withPrototypes) assert.strictEqual(mayHoldMapStructure(text), true, name);
    });

    test('no source of the repository\'s own test programs is passed over while its tokens hold a prototype', () => {
        const root = path.resolve(__dirname, '../../../../test-programs');
        const sources: string[] = [];
        const walk = (dir: string) => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) walk(full);
                else if (/\.(clw|inc|equ)$/i.test(entry.name)) sources.push(full);
            }
        };
        walk(root);
        assert.ok(sources.length > 20, `found the test programs under ${root}`);
        let passedOver = 0;
        for (const file of sources) {
            const text = fs.readFileSync(file, 'latin1');
            if (mayHoldMapStructure(text)) continue;
            passedOver++;
            assert.strictEqual(prototypesOf(text), 0, path.basename(file));
        }
        assert.ok(passedOver > 0, 'some of them are passed over, so the check above ran');
    });
});

suite('Classifying the prototypes of a MAP-included file twice (#937)', () => {
    const marks = (tokens: Token[]) => tokens.map(t => `${t.line}:${t.value}:${t.subType ?? ''}:${t.label ?? ''}`);
    const BARE = lines("  SECTION('OTHER')", '  NotMine(LONG pValue),LONG', "  SECTION('PROTOS')", '  InSect(LONG pValue),LONG', '  Bare,LONG');

    test('a second classification changes nothing', () => {
        const tokens = new ClarionTokenizer(BARE).tokenize();
        classifyIncludedPrototypes(tokens);
        const once = marks(tokens);
        classifyIncludedPrototypes(tokens);
        assert.deepStrictEqual(marks(tokens), once);
        const labels = tokens.filter(t => t.subType === TokenType.MapProcedure).map(t => t.label);
        for (const name of ['NotMine', 'InSect', 'Bare']) assert.ok(labels.includes(name), name);
    });

    test('a second classification under the same section changes nothing', () => {
        const tokens = new ClarionTokenizer(BARE).tokenize();
        classifyIncludedPrototypes(tokens, 'PROTOS');
        const once = marks(tokens);
        classifyIncludedPrototypes(tokens, 'PROTOS');
        assert.deepStrictEqual(marks(tokens), once);
        assert.deepStrictEqual(tokens.filter(t => t.subType === TokenType.MapProcedure).map(t => t.label), ['InSect', 'Bare']);
    });
});

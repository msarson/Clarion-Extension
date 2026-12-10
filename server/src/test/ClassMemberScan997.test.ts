/**
 * #997 — the class-body member scans (scanClassBodyForAllMembers, scanClassBodyForMember) read
 * the nesting of a class's member structures by the rule MethodOverloadResolver and Find All
 * References share (classBodyNesting):
 * - a method named Queue, Group or Record is a prototype, not a structure's start;
 * - a GROUP member whose label has a prefix (`Pre:G GROUP`) opens a structure;
 * - a data member named Group, Queue or Record (`Group LONG`) opens nothing. An unlabelled
 *   GROUP, QUEUE or RECORD opens a structure only when nothing but attributes follows it.
 * Each shape compiles and runs on Clarion 10 and 12, as a class member and as a GROUP field
 * (`Pre:G GROUP` as a class member; a QUEUE cannot be one).
 */
import * as assert from 'assert';
import { classBodyNesting, scanClassBodyForAllMembers, scanClassBodyForMember, selectBestMemberOverload } from '../utils/ClassMemberScan';

const countParams = (line: string): number => {
    const m = line.match(/PROCEDURE\s*\(([^)]*)\)/i);
    return m && m[1].trim() ? m[1].split(',').length : 0;
};

/** A class (or GROUP) named `name` whose body is `body`, then a class after it whose member must not leak in. */
const source = (name: string, header: string, body: string[]): string => [
    `${name}${' '.repeat(Math.max(1, 12 - name.length))}${header}`,
    ...body,
    '             END',
    "After        CLASS,TYPE",
    'Leak           PROCEDURE',
    '             END',
].join('\r\n');

const CASES: { what: string; header: string; body: string[] }[] = [
    { what: 'a method named Queue', header: 'CLASS,TYPE', body: ['Queue          PROCEDURE(LONG n)'] },
    { what: 'a method named Group', header: 'CLASS,TYPE', body: ['Group          PROCEDURE'] },
    { what: 'a GROUP member whose label has a prefix', header: 'CLASS,TYPE', body: ['Pre:G          GROUP', 'F                LONG', '               END'] },
    { what: 'a data member named Group', header: 'CLASS,TYPE', body: ['Group          LONG'] },
    { what: 'a data member named Queue', header: 'CLASS,TYPE', body: ['Queue          LONG'] },
    { what: 'a data member named Record', header: 'CLASS,TYPE', body: ['Record         STRING(20)'] },
    { what: 'a GROUP field named Group', header: 'GROUP,TYPE', body: ['Group          LONG'] },
];

suite('Class-body member scans: one nesting rule (#997)', () => {
    for (const c of CASES) {
        const kind = c.header.startsWith('GROUP') ? 'GROUP' : 'CLASS';
        const member = kind === 'GROUP' ? 'Show           LONG' : 'Show           PROCEDURE';
        const text = source('Holder', c.header, [...c.body, member]);

        test(`all members: ${c.what} before Show, and nothing of the class after`, () => {
            const names = scanClassBodyForAllMembers('holder.inc', 'Holder', kind, text).map(m => m.name);
            assert.ok(names.includes('Show'), `Show is a member: ${names.join(', ')}`);
            assert.ok(!names.includes('Leak'), `Leak belongs to the class after: ${names.join(', ')}`);
        });

        test(`one member: ${c.what} before Show`, () => {
            const found = scanClassBodyForMember('holder.inc', 'Holder', 'Show', undefined, kind, countParams, selectBestMemberOverload, text);
            assert.ok(found, 'Show is found');
            assert.strictEqual(found!.line, c.body.length + 1);
            const leak = scanClassBodyForMember('holder.inc', 'Holder', 'Leak', undefined, kind, countParams, selectBestMemberOverload, text);
            assert.strictEqual(leak, null, 'Leak belongs to the class after');
        });
    }
});

suite('classBodyNesting (#997)', () => {
    const cases: [string, 'open' | 'oneLine' | 'close' | 'other'][] = [
        ['Group LONG', 'other'],
        ['Queue LONG', 'other'],
        ['Record STRING(20)', 'other'],
        ['Group LONG  ', 'other'],
        ['Ends LONG', 'other'],
        ['Pre:Group LONG', 'other'],
        ['Group\tLONG', 'other'],
        ['Queue PROCEDURE(LONG n)', 'other'],
        ['Pre:G GROUP', 'open'],
        ['G GROUP,PRE(Pre)', 'open'],
        ['GROUP', 'open'],
        ['GROUP  ', 'open'],
        ['GROUP,PRE(X)', 'open'],
        ['GROUP(T),DIM(2)', 'open'],
        ['group', 'open'],
        ['QUEUE(T)', 'open'],
        ['Pt GROUP(PointT) END', 'oneLine'],
        ['Pt GROUP(PointT).', 'oneLine'],
        ['END', 'close'],
        ['END  ', 'close'],
        ['.', 'close'],
    ];
    for (const [code, want] of cases) {
        test(`"${code}" is ${want}`, () => assert.strictEqual(classBodyNesting(code), want));
    }
});

import * as assert from 'assert';
import * as path from 'path';
import { pathToCanonicalUri, toFsPath } from '../utils/UriUtils';

/**
 * Tests for the URI canonicalisation helper introduced for task `5b42b29b`.
 * VS Code's canonical URI form on Windows is `file:///<drive>%3A/...` with a
 * lowercase drive letter; the helper exists so server-side construction sites
 * agree with that form and don't duplicate `TokenCache` entries.
 */
suite('UriUtils — pathToCanonicalUri', () => {

    test('Windows path with uppercase drive letter — encodes colon, lowercases drive', () => {
        assert.strictEqual(
            pathToCanonicalUri('C:\\Users\\msars\\Foo.clw'),
            'file:///c%3A/Users/msars/Foo.clw'
        );
    });

    test('Windows path with lowercase drive letter — encodes colon, drive stays lower', () => {
        assert.strictEqual(
            pathToCanonicalUri('f:\\Playground\\SimpleNewSln\\OtherModule.clw'),
            'file:///f%3A/Playground/SimpleNewSln/OtherModule.clw'
        );
    });

    test('Windows path with forward slashes already — encodes colon, normalises drive', () => {
        assert.strictEqual(
            pathToCanonicalUri('D:/projects/repo/file.clw'),
            'file:///d%3A/projects/repo/file.clw'
        );
    });

    test('POSIX absolute path — prepends file:/// only, no drive encoding', () => {
        assert.strictEqual(
            pathToCanonicalUri('/home/user/code/file.clw'),
            'file:////home/user/code/file.clw'
        );
    });

    test('bare filename (no path, no drive) — file:/// prefix only, no encoding', () => {
        // Defensive: bare filenames should NOT reach this helper after the
        // d2fadc09 fix, but if they do the helper is idempotent and minimal.
        assert.strictEqual(
            pathToCanonicalUri('Foo.clw'),
            'file:///Foo.clw'
        );
    });

    test('idempotent on Windows', () => {
        const once = pathToCanonicalUri('C:\\foo\\bar.clw');
        // Strip the file:/// prefix and feed it back through. The helper
        // doesn't recognise URI inputs explicitly — but applied to its own
        // OUTPUT-as-path-string it should preserve the canonical form.
        const stripped = once.replace(/^file:\/\/\//, '').replace(/%3A/, ':');
        const twice = pathToCanonicalUri(stripped);
        assert.strictEqual(twice, once,
            `helper not idempotent: first=${once}, second=${twice}`);
    });

    test('matches VS Code canonical form for the f:\\Playground\\SimpleNewSln\\SimpleNewSln.clw repro path', () => {
        // The exact path that surfaced d2fadc09 / 5b42b29b in Mark's repro.
        // VS Code's TextDocument layer keys this file as
        // `file:///f%3A/Playground/SimpleNewSln/SimpleNewSln.clw`.
        const repro = 'f:\\Playground\\SimpleNewSln\\SimpleNewSln.clw';
        assert.strictEqual(
            pathToCanonicalUri(repro),
            'file:///f%3A/Playground/SimpleNewSln/SimpleNewSln.clw'
        );
    });
});

/** #909 — the reverse: a path, or a file URI in any spelling, to an OS path. */
suite('UriUtils — toFsPath (#909)', () => {
    // Separators as this platform's path.normalize writes them.
    const os = (p: string) => path.normalize(p);

    test('a file URI with an encoded space and colon is decoded', () => {
        assert.strictEqual(toFsPath('file:///c%3A/My%20Dir/a.clw'), os('c:/My Dir/a.clw'));
    });

    test('a file URI with a plain colon and two or three slashes', () => {
        assert.strictEqual(toFsPath('file:///C:/Dir/a.clw'), os('C:/Dir/a.clw'));
        assert.strictEqual(toFsPath('FILE://C:/Dir/a.clw'), os('C:/Dir/a.clw'));
    });

    test('the drive letter keeps the case it was given in (callers compare without regard to case)', () => {
        assert.strictEqual(toFsPath('file:///c%3A/Dir/a.clw')[0], 'c');
        assert.strictEqual(toFsPath('file:///C%3A/Dir/a.clw')[0], 'C');
        assert.strictEqual(toFsPath('c:\\Dir\\a.clw')[0], 'c');
    });

    test('a plain path holding a % is not decoded', () => {
        assert.strictEqual(toFsPath('C:\\Dir\\50%20off\\a.clw'), os('C:\\Dir\\50%20off\\a.clw'));
        assert.strictEqual(toFsPath('C:\\Dir\\100%\\a.clw'), os('C:\\Dir\\100%\\a.clw'));
    });

    test('a plain path is normalized', () => {
        assert.strictEqual(toFsPath('C:/Dir/sub/../a.clw'), os('C:/Dir/a.clw'));
    });

    test('a file URI with a malformed escape is left undecoded', () => {
        assert.strictEqual(toFsPath('file:///c:/Dir/100%/a.clw'), os('c:/Dir/100%/a.clw'));
    });

    test('a UNC file URI loses its host marker: file://server/share reads as the relative path server/share (as it does today)', () => {
        assert.strictEqual(toFsPath('file://server/share/a.clw'), os('server/share/a.clw'));
    });
});

// pi-scriptc adapter for "ignore" (tsconfig paths map it here in the native profile).
//
// A port of ignore@7.0.8 (https://github.com/kaelzhang/node-ignore), index.js, MIT License:
//
//   Copyright (c) 2013 Kael Zhang <i@kael.me>, contributors
//   http://kael.me/
//
//   Permission is hereby granted, free of charge, to any person obtaining
//   a copy of this software and associated documentation files (the
//   "Software"), to deal in the Software without restriction, including
//   without limitation the rights to use, copy, modify, merge, publish,
//   distribute, sublicense, and/or sell copies of the Software, and to
//   permit persons to whom the Software is furnished to do so, subject to
//   the following conditions:
//
//   The above copyright notice and this permission notice shall be
//   included in all copies or substantial portions of the Software.
//
//   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
//   EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
//   MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
//   NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE
//   LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
//   OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION
//   WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
//
// scriptc compiles index.js only as a Node island (SC8005): the REPLACERS table of [RegExp, replacer of arity 1-4,
// string] tuples has no single layout (SC2003), and makeRegexPrefix converts a union to a string and calls methods on
// a union-typed `matcher` (SC1090). This port keeps the translation, its order and its comments, and changes only
// the shapes scriptc refuses:
//
//   - every REPLACERS step is a record of one shape, and every replacer takes (groups, index, input), where
//     `groups[0]` is the match and `groups[n]` capture n (EMPTY for one that did not participate: every replacer
//     treats such a capture as falsy or never sees one)
//   - String.prototype.replace with a callback is done by `replaceWith`, an exec loop with the same semantics
//   - Object.defineProperty / Symbol keys / getters that redefine themselves become plain fields
//   - `pattern[i]` past the end (undefined in JS) is read with `charAt`, whose EMPTY never names a real character
//   - the token objects of pinWildcards get one shape, and forEach/reduce callbacks that write outer locals are loops
//   - `new RegExp` goes through `newRegExp`, which gives the reason of a SyntaxError in V8's words (scriptc's engine
//     words "Unmatched ')'", "Unterminated group" and "numbers out of order in {} quantifier" differently)
//
// Surface: `ignore(options)` returning an `Ignore` with add (string or string array), addPattern, ignores, test,
// checkIgnore, createFilter, filter, and `isPathValid`. Not ported: adding another Ignore instance or a
// `{pattern, mark}` object to add() (#32), and the non-string path TypeError (the parameter type is string).
import process from "node:process";

const UNDEFINED_STRING = "undefined";
const EMPTY = "";
const SPACE = " ";
const ESCAPE = "\\";

// The characters that carry a meaning of their own inside a regular
//   expression, so a literal one has to be escaped before it is emitted.
const REGEX_LITERAL_SPECIAL = /[.*+?()[\]{}^$|\\/]/;
// A line of only spaces is blank -- the trailing-space trimming empties it --
//   but a line holding a tab is a pattern for a tab-named path, since git
//   never trims a tab.
const REGEX_TEST_BLANK_LINE = /^ +$/;
const REGEX_INVALID_TRAILING_BACKSLASH = /(?:[^\\]|^)\\$/;
const REGEX_REPLACE_LEADING_EXCAPED_EXCLAMATION = /^\\!/;
const REGEX_REPLACE_LEADING_EXCAPED_HASH = /^\\#/;
const REGEX_SPLITALL_CRLF = /\r?\n/g;

// Invalid:
// - /foo,
// - ./foo,
// - ../foo,
// - .
// - ..
// Valid:
// - .foo
const DOUBLE_SLASH = "//";
const SLASH_CODE = 47;
const DOT_CODE = 46;

const SLASH = "/";

// `String.prototype.lastIndexOf` clamps a negative start to 0 and searches there; spelled out so that no runtime
// has to agree on it.
function lastIndexOfSlash(path: string, from: number): number {
	return path.lastIndexOf(SLASH, from < 0 ? 0 : from);
}

// `String.prototype.replace(matcher, callback)` for a non-sticky matcher: every match when it is global, else the
//   first. The callback gets the match and its captures as one array, the offset, and the whole input.
function replaceWith(
	input: string,
	matcher: RegExp,
	replacer: (groups: string[], index: number, input: string) => string,
): string {
	const global = matcher.global;
	matcher.lastIndex = 0;
	let out = EMPTY;
	let last = 0;

	for (;;) {
		const match = matcher.exec(input);
		if (match === null) {
			break;
		}

		const groups: string[] = [];
		for (let at = 0; at < match.length; at++) {
			const group = match[at];
			groups.push(group === undefined ? EMPTY : group);
		}

		const matched = groups[0];
		out += input.slice(last, match.index) + replacer(groups, match.index, input);
		last = match.index + matched.length;

		if (!global) {
			break;
		}

		if (matched.length === 0) {
			matcher.lastIndex = matcher.lastIndex + 1;
		}
	}

	matcher.lastIndex = 0;
	return out + input.slice(last);
}

// A pattern can compile to a source no engine accepts: an escaped backslash before a metacharacter (`a\\(`,
//   `a\\)`, `a\\{2,1}`) unescapes the metacharacter too, and a POSIX class name that is an Object.prototype
//   member (`[[:toString:](]`) expands to text that ends the class early. index.js then throws V8's SyntaxError,
//   from add() (the class probe) or from the first match (the rule's regex). Other engines word the reason
//   differently; these are the reasons such a source can provoke, put back into V8's words so that the message is
//   the same everywhere. (V8 never gives these reasons itself, so under Node this changes nothing.)
const v8RegexReason = (reason: string): string => {
	switch (reason) {
		case "extraneous characters at the end":
			return "Unmatched ')'";
		case "expecting ')'":
			return "Unterminated group";
		case "invalid repetition count":
			return "numbers out of order in {} quantifier";
		default:
			return reason;
	}
};

// `new RegExp(source, flags)`, throwing V8's message for a source it refuses.
const newRegExp = (source: string, flags: string): RegExp => {
	try {
		return new RegExp(source, flags);
	} catch (error) {
		if (error instanceof SyntaxError) {
			const { message } = error;
			const at = message.lastIndexOf(": ");
			const reason = at < 0 ? EMPTY : message.slice(at + 2);
			const v8 = v8RegexReason(reason);
			if (v8 !== reason) {
				throw new SyntaxError(message.slice(0, at + 2) + v8);
			}
		}
		throw error;
	}
};

// See fixtures #59
const cleanRangeBackSlash = (slashes: string): string => {
	const { length } = slashes;
	return slashes.slice(0, length - (length % 2));
};

// > The range notation, e.g. [a-zA-Z],
// > can be used to match one of the characters in a range.
//
// gitignore(5) defers to fnmatch(3) for this, and git implements it in
//   `wildmatch.c`.  A bracket expression has a sub-grammar of its own, which
//   is neither the surrounding pattern grammar nor the JavaScript one:
//
//   - a `]` right after `[` or `[!` is a literal member, not the terminator
//   - `[:alpha:]` names one of twelve POSIX classes
//   - `\` escapes the next member, `]` included
//   - `*`, `?` and `.` are plain literal members
//   - an unterminated expression makes the whole pattern match nothing
//
// which means the expression can not be located -- let alone translated -- by
//   a regular expression.  It is scanned out of the pattern before the
//   replacers below run, and put back once they are done, so that neither the
//   metacharacter escaper nor the `?` / `*` replacers ever see its body.

// git classifies with its own ASCII-only ctype macros (`wildmatch.c`), never
//   with the C library ones, so these must not be mapped onto `\d` / `\w` /
//   `\s`, which are wider.  `/` is left out of every expansion, because a
//   bracket expression never matches a path separator.
//
// The original looks the name up in a plain object literal, so the names of
//   Object.prototype's members also "exist" there and expand to the string form
//   of that member. They are reproduced so that `[[:constructor:]]` compiles to
//   the same expression. EMPTY means an unknown class.
const posixClass = (name: string): string => {
	switch (name) {
		case "alnum":
			return "0-9A-Za-z";
		case "alpha":
			return "A-Za-z";
		case "blank":
			return " \\t";
		case "cntrl":
			return "\\x00-\\x1f\\x7f";
		case "digit":
			return "0-9";
		case "graph":
			return "!-.0-~";
		case "lower":
			return "a-z";
		case "print":
			return " -.0-~";
		case "punct":
			return "!-.:-@\\[-`{-~";
		// git's `sane-ctype.h` classifies \v and \f as control, not space,
		//   unlike C's `isspace`
		case "space":
			return " \\t\\n\\r";
		case "upper":
			return "A-Z";
		case "xdigit":
			return "0-9A-Fa-f";
		case "__proto__":
			return "[object Object]";
		case "constructor":
			return "function Object() { [native code] }";
		case "toString":
		case "toLocaleString":
		case "valueOf":
		case "hasOwnProperty":
		case "isPrototypeOf":
		case "propertyIsEnumerable":
		case "__defineGetter__":
		case "__defineSetter__":
		case "__lookupGetter__":
		case "__lookupSetter__":
			return `function ${name}() { [native code] }`;
		default:
			return EMPTY;
	}
};

const CLASS_MEMBERS_TO_ESCAPE = "\\]^-[";

const escapeMember = (char: string): string => (CLASS_MEMBERS_TO_ESCAPE.indexOf(char) < 0 ? char : ESCAPE + char);

// > if (matched == negated || ((flags & WM_PATHNAME) && text_ch == '/'))
// >   return WM_ABORT_TO_STARSTAR;                     (git, `wildmatch.c`)
// A bracket expression never matches a path separator, whatever its members
//   say, so a negated class gets `/` as one more excluded character, while a
//   plain one -- where a literal member or a range could still let `/` in --
//   is guarded with a lookahead, `/` being impossible to subtract from a
//   JavaScript character class.
const NON_SLASH = "(?!\\/)";

const classSource = (negated: string, body: string): string => {
	if (negated) {
		return `[^\\/${body}]`;
	}

	const source = `[${body}]`;
	const probe = newRegExp(source, EMPTY);

	return probe.test(SLASH) ? NON_SLASH + source : source;
};

// The result of scanBracket. `found` false stands for the original's `null`.
interface ScannedBracket {
	found: boolean;
	end: number;
	source: string;
}

const NOT_SCANNED: ScannedBracket = { found: false, end: 0, source: EMPTY };

// Scan the bracket expression that starts at `pattern[start] === '['`,
//   mirroring the member loop of git's `wildmatch.c`.
// @returns `found: false` if the expression is never terminated, which makes
//   the whole pattern match nothing.
const scanBracket = (pattern: string, start: number): ScannedBracket => {
	const { length } = pattern;
	let index = start + 1;
	let negated = EMPTY;

	const lead = pattern.charAt(index);
	if (lead === "!" || lead === "^") {
		negated = "^";
		index++;
	}

	let body = EMPTY;

	// The member a `-` could start a range from, or EMPTY when the previous
	//   member can not open one (start of the body, or a range / POSIX class
	//   that has just closed)
	let prev = EMPTY;

	// git scans the members with a do-while, so the first one is consumed
	//   unconditionally.  That is the whole reason a leading `]` is a member
	//   and not the terminator.
	for (;;) {
		// EMPTY past the end, where the original reads `undefined`
		const char = pattern.charAt(index);

		if (char === EMPTY) {
			return NOT_SCANNED;
		}

		if (char === ESCAPE) {
			const escaped = pattern.charAt(index + 1);
			if (escaped === EMPTY) {
				return NOT_SCANNED;
			}
			body += escapeMember(escaped);
			prev = escaped;
			index++;
		} else if (char === "-" && prev && index + 1 < length && pattern.charAt(index + 1) !== "]") {
			index++;
			let to = pattern.charAt(index);
			if (to === ESCAPE) {
				// A pattern can not end on a lone backslash -- `checkPattern` has
				//   already thrown it away -- so there is an upper bound to read.
				index += 1;
				to = pattern.charAt(index);
			}
			// An out-of-order range matches nothing in git but is a syntax error in
			//   JavaScript, so it is dropped.  Its lower bound stays: git tests it
			//   as a plain member before it ever looks at the `-`, so `[c-a]` does
			//   match `c`.
			// (`to` is never EMPTY here; the original compares with `undefined`,
			//   which is false as well.)
			if (to !== EMPTY && prev <= to) {
				body += `-${escapeMember(to)}`;
			}
			prev = EMPTY;
		} else if (char === "[" && pattern.charAt(index + 1) === ":") {
			const nameStart = index + 2;
			let end = nameStart;
			while (end < length && pattern.charAt(end) !== "]") {
				end++;
			}

			if (end === length) {
				return NOT_SCANNED;
			}

			if (end > nameStart && pattern.charAt(end - 1) === ":") {
				const expanded = posixClass(pattern.slice(nameStart, end - 1));

				// An unknown class name makes the whole pattern match nothing
				if (expanded === EMPTY) {
					return NOT_SCANNED;
				}

				body += expanded;
				prev = EMPTY;
				index = end;
			} else {
				// No `:]` to close it, so the `[` is a plain member and scanning
				//   resumes right after it.
				body += escapeMember("[");
				prev = "[";
				index = nameStart - 2;
			}
		} else {
			body += escapeMember(char);
			prev = char;
		}

		index++;

		if (pattern.charAt(index) === "]") {
			return {
				found: true,
				end: index,
				source: classSource(negated, body),
			};
		}
	}
};

// An empty JavaScript class can never match, which is how a pattern that git
//   gives up on (`WM_ABORT_ALL`) is expressed here.
const NEVER_MATCH = "[]";

// A NUL can appear in neither a `.gitignore` line nor a path, which makes it
//   the one safe placeholder character.  A literal one in the pattern is
//   held aside all the same, so a collision is impossible by construction.
const PLACEHOLDER = "\u0000";
const REGEX_RESTORE_PLACEHOLDER = new RegExp(`${PLACEHOLDER}(\\d+)${PLACEHOLDER}`, "g");

// The one wildcard the chain does not expand for itself is a trailing `*`. How
//   it expands depends on the mode (`regex` vs `checkRegex`), so `_make` is
//   left to do it, and until then the pending wildcard travels as this marker.
//   That is what keeps it apart from a user-escaped literal `\*`: the unescape
//   steps collapse the escaped one to the exact `\*` a wildcard would leave
//   behind, so by the time `_make` runs the two are otherwise the same string
//   and a literal star gets wrongly rewritten into a wildcard. This marker is a
//   private-use character no compiled pattern carries, and it never survives
//   into a `RegExp` -- `_make` always turns it back into a real wildcard first.
const TRAILING_WILDCARD = "\uE000";

interface ExtractedBrackets {
	source: string;
	sources: string[];
}

// Replace every bracket expression with a placeholder the replacers below
//   leave alone, and translate it separately.
const extractBrackets = (pattern: string): ExtractedBrackets => {
	const sources: string[] = [];

	const { length } = pattern;
	let out = EMPTY;
	let index = 0;

	while (index < length) {
		const char = pattern.charAt(index);

		if (char === ESCAPE) {
			// > Put a backslash ("\") in front of ... a character to make it literal.
			//                                            (gitignore(5) -> fnmatch(3))
			// A backslash quotes the next character, whatever it is, so `\d` is a
			//   literal `d`, not the regex digit class, and `\?` is a literal `?`,
			//   not a wildcard. Held aside as its literal here, the escape never
			//   reaches the replacers below, which would otherwise let `\d`, `\b`,
			//   `\1`, `\/` keep their regular-expression meaning, and would turn a
			//   `\?` into `[^\/]`.
			//
			// Four escapes are left for the chain, each with dedicated handling it
			//   would be wrong to bypass: `\*` (a literal star, told apart from a
			//   wildcard by `TRAILING_WILDCARD` and the wildcard replacers), `\[`
			//   (a literal bracket, the one `[` the bracket replacer still expects),
			//   `\ ` (a quoted trailing space), and `\\` (a literal backslash). A
			//   lone trailing backslash never reaches here -- `checkPattern` throws
			//   it out first.
			const escaped = pattern.charAt(index + 1);

			if (escaped === "*" || escaped === "[" || escaped === SPACE || escaped === ESCAPE) {
				out += pattern.slice(index, index + 2);
			} else if (escaped === EMPTY) {
				// It does reach here after an escaped backslash (`\\\`): the original
				//   holds `undefined` aside, and its string form is what gets restored.
				sources.push(UNDEFINED_STRING);
				out += `${PLACEHOLDER}${sources.length - 1}${PLACEHOLDER}`;
			} else {
				sources.push(REGEX_LITERAL_SPECIAL.test(escaped) ? ESCAPE + escaped : escaped);
				out += `${PLACEHOLDER}${sources.length - 1}${PLACEHOLDER}`;
			}

			index += 2;
		} else if (char === PLACEHOLDER) {
			// Hold a literal placeholder character aside as well, so that pattern
			//   text can never be mistaken for a placeholder we emitted.
			sources.push(`[${PLACEHOLDER}]`);
			out += `${PLACEHOLDER}${sources.length - 1}${PLACEHOLDER}`;
			index++;
		} else if (char === "[") {
			const scanned = scanBracket(pattern, index);

			if (!scanned.found) {
				// git gives up on the whole pattern (`WM_ABORT_ALL`), so whatever
				//   follows can not make it match either.
				sources.push(NEVER_MATCH);
				out += `${PLACEHOLDER}${sources.length - 1}${PLACEHOLDER}`;
				index = length;
			} else {
				sources.push(scanned.source);
				out += `${PLACEHOLDER}${sources.length - 1}${PLACEHOLDER}`;
				index = scanned.end + 1;
			}
		} else {
			out += char;
			index++;
		}
	}

	return {
		source: out,
		sources,
	};
};

// A step of the chain below is normally a `[matcher, replacer]` pair handed
//   to `String.replace`. `direct` marks the ones that are plain string work
//   instead, and take `(source, pattern)`.
//
// Anchoring the two ends is exactly that -- a test of one character and a
//   concatenation -- and putting it through the regular expression engine
//   cost a third of this chain for nothing: 167ns where 10ns does the same
//   job. The two are still steps in the same list, in the same places,
//   because their position in the order is part of what they mean.
//
// In this port a step is one record shape. A direct step carries its transform
//   in `direct` (with `matcher` unused); a replace step carries `matcher` and
//   `replacer`, and `required` (EMPTY when there is none: `indexOf(EMPTY)` is
//   never negative, so the shortcut never fires).
interface Replacer {
	readonly isDirect: boolean;
	readonly matcher: RegExp;
	readonly replacer: (groups: string[], index: number, input: string) => string;
	readonly required: string;
	readonly direct: (source: string, pattern: string) => string;
}

const UNUSED_MATCHER = /(?:)/;
const unusedReplacer = (groups: string[], _index: number, _input: string): string => groups[0];
const unusedDirect = (source: string, _pattern: string): string => source;

const step = (
	matcher: RegExp,
	replacer: (groups: string[], index: number, input: string) => string,
	required: string,
): Replacer => ({
	isDirect: false,
	matcher,
	replacer,
	required,
	direct: unusedDirect,
});

const directStep = (direct: (source: string, pattern: string) => string): Replacer => ({
	isDirect: true,
	matcher: UNUSED_MATCHER,
	replacer: unusedReplacer,
	required: EMPTY,
	direct,
});

// A separator at the beginning or in the middle of a pattern, as opposed to
//   one at the very end.
const REGEX_INNER_SLASH = /\/(?!$)/;

// > If the pattern ends with a slash,
// > it is removed for the purpose of the following description,
// > but it would only find a match with a directory.
// > In other words, foo/ will match a directory foo and paths underneath it,
// > but will not match a regular file or a symbolic link foo
// >  (this is consistent with the way how pathspec works in general in Git).
// '`foo/`' will not match regular file '`foo`' or symbolic link '`foo`'
// -> ignore-rules will not deal with it, because it costs extra `fs.stat` call
//      you could use option `mark: true` with `glob`

// '`foo/`' should not continue with the '`..`'
// The chain that turns one gitignore pattern into a regular expression
//   source, in order. A step is either
//
//   step(matcher, replacer)            handed to `String.replace`
//   step(matcher, replacer, required)  the same, but skipped outright unless
//                                        `required` appears in the string, which
//                                        the matcher cannot match without
//   directStep(transform)              plain string work, taking (source, pattern)
//
// The `required` character is only ever a shortcut: finding it does not mean
//   the matcher will match, and not finding it means it cannot. It is there
//   because scanning for one character costs a fraction of running a matcher
//   that then finds nothing -- for the wildcard step, whose `[^\\]+`
//   backtracks its way through the whole string before giving up, 11ns
//   against 400ns.
const REPLACERS: Replacer[] = [
	step(
		// Remove BOM
		// TODO:
		// Other similar zero-width characters?
		/^\uFEFF/,
		(): string => EMPTY,
		"\uFEFF",
	),

	step(
		// A trailing line terminator, left on when a whole file's contents are
		//   added as one pattern rather than split into lines. git never sees one
		//   -- it reads a `.gitignore` line by line -- so it is not part of the
		//   pattern and is dropped here, apart from the trailing-space trimming,
		//   which follows git in touching spaces and nothing else.
		/[\r\n]+$/,
		(): string => EMPTY,
		EMPTY,
	),

	// > Trailing spaces are ignored unless they are quoted with backslash ("\")
	step(
		// Only spaces, never tabs or other whitespace: git trims a trailing run
		//   of `' '` and nothing else (dir.c, `trim_trailing_spaces`, a single
		//   `case ' '`), so a pattern ending in a tab keeps it as a literal.
		// (a\ ) -> (a )
		// (a  ) -> (a)
		// (a ) -> (a)
		// (a \ ) -> (a  )
		/((?:\\\\)*?)(\\? +)$/,
		(groups: string[]): string => groups[1] + (groups[2].indexOf("\\") === 0 ? SPACE : EMPTY),
		EMPTY,
	),

	// Replace (\ ) with ' '
	// Only a space: an escaped tab or other whitespace is already a literal by
	//   the time it reaches here, and a bare tab must be left as one, not turned
	//   into a space.
	// (\ ) -> ' '
	// (\\ ) -> '\\ '
	// (\\\ ) -> '\\ '
	step(
		/(\\+?) /g,
		(groups: string[]): string => {
			const m1 = groups[1];
			const { length } = m1;
			return m1.slice(0, length - (length % 2)) + SPACE;
		},
		EMPTY,
	),

	// Escape metacharacters
	// which is written down by users but means special for regular expressions.

	// > There are 12 characters with special meanings:
	// > - the backslash \,
	// > - the caret ^,
	// > - the dollar sign $,
	// > - the period or dot .,
	// > - the vertical bar or pipe symbol |,
	// > - the question mark ?,
	// > - the asterisk or star *,
	// > - the plus sign +,
	// > - the opening parenthesis (,
	// > - the closing parenthesis ),
	// > - and the opening square bracket [,
	// > - the opening curly brace {,
	// > These special characters are often called "metacharacters".
	step(/[\\$.|*+(){^]/g, (groups: string[]): string => `\\${groups[0]}`, EMPTY),

	step(
		// > a question mark (?) matches a single character
		/(?!\\)\?/g,
		(): string => "[^/]",
		"?",
	),

	// leading slash
	step(
		// > A leading slash matches the beginning of the pathname.
		// > For example, "/*.c" matches "cat-file.c" but not "mozilla-sha1/sha1.c".
		// A leading slash matches the beginning of the pathname
		/^\//,
		(): string => "^",
		SLASH,
	),

	// replace special metacharacter slash after the leading slash
	step(/\//g, (): string => "\\/", SLASH),

	step(
		// > A leading "**" followed by a slash means match in all directories.
		// > For example, "**/foo" matches file or directory "foo" anywhere,
		// > the same as pattern "foo".
		// > "**/foo/bar" matches file or directory "bar" anywhere that is directly
		// >   under directory "foo".
		// Notice that the '*'s have been replaced as '\\*'
		/^\^*(?:\\\*\\\*\\\/)+/,

		// '**/foo' <-> 'foo'
		(): string => "^(?:.*\\/)?",
		"*",
	),

	// starting
	directStep(
		// there will be no leading '/'
		//   (which has been replaced by section "leading slash")
		// If starts with '**', adding a '^' to the regular expression also works
		(source: string, pattern: string): string => {
			// Nothing to anchor to, or already anchored
			if (!source || source.charAt(0) === "^") {
				return source;
			}

			// If has a slash `/` at the beginning or middle
			const anchor = !REGEX_INNER_SLASH.test(pattern)
				? // > Prior to 2.22.1
					// > If the pattern does not contain a slash /,
					// >   Git treats it as a shell glob pattern
					// Actually, if there is only a trailing slash,
					//   git also treats it as a shell glob pattern

					// After 2.22.1 (compatible but clearer)
					// > If there is a separator at the beginning or middle (or both)
					// > of the pattern, then the pattern is relative to the directory
					// > level of the particular .gitignore file itself.
					// > Otherwise the pattern may also match at any level below
					// > the .gitignore level.
					"(?:^|\\/)"
				: // > Otherwise, Git treats the pattern as a shell glob suitable for
					// >   consumption by fnmatch(3)
					"^";

			return anchor + source;
		},
	),

	// two globstars
	step(
		// Use lookahead assertions so that we could match more than one `'/**'`
		/\\\/\\\*\\\*(?=\\\/|$)/g,

		// Zero, one or several directories
		// should not use '*', or it will be replaced by the next replacer

		// Check if it is not the last `'/**'`
		(_groups: string[], index: number, str: string): string =>
			index + 6 < str.length
				? // case: /**/ at the end of the pattern, i.e. a trailing `'/**/'`
					// > A trailing `"/**/"` (a trailing `"/**"` restricted to directories)
					// >   matches everything inside, but it should not match the current
					// >   folder itself, so it requires at least one directory segment.
					// 'a/**/' matches 'a/b/', 'a/x/y/' but not 'a/'
					str.slice(index + 6) === "\\/"
					? "(?:\\/[^\\/]+)+"
					: // case: /**/
						// > A slash followed by two consecutive asterisks then a slash matches
						// >   zero or more directories.
						// > For example, "a/**/b" matches "a/b", "a/x/b", "a/x/y/b" and so on.
						// '/**/'
						"(?:\\/[^\\/]+)*"
				: // case: /**
					// > A trailing `"/**"` matches everything inside.

					// #21: everything inside but it should not include the current folder
					"\\/.+",
		"*",
	),

	// normal intermediate wildcards
	step(
		// Never replace escaped '*'
		// ignore rule '\*' will match the path '*'

		// 'abc.*/' -> go
		// 'abc.*'  -> skip this rule,
		//    coz trailing single wildcard will be handed by [trailing wildcard]
		/(^|[^\\]+)(\\\*)+(?=.+)/g,

		// '*.js' matches '.js'
		// '*.js' doesn't match 'abc'
		(groups: string[]): string => {
			// 1.
			// > An asterisk "*" matches anything except a slash.
			// 2.
			// > Other consecutive asterisks are considered regular asterisks
			// > and will match according to the previous rules.
			const unescaped = groups[2].replace(/\\\*/g, "[^\\/]*");
			return groups[1] + unescaped;
		},
		"*",
	),

	// trailing wildcard, held apart from a literal star
	step(
		// The step above leaves a trailing `*` alone, so a single `\*` is all that
		//   can be left at the end here. Whether it is a wildcard or a literal
		//   turns on the backslashes the user put in front of it: the escaper has
		//   since doubled every one, so what stands here is those `2N` doubled
		//   backslashes and then the star's own escape. An even number of the
		//   original `N` leaves the star unescaped -- a wildcard -- and an odd
		//   number escapes it -- a literal. This runs while the two are still
		//   distinct, before the unescape steps below collapse the literal onto
		//   the very `\*` a wildcard leaves behind.
		/(^|[^\\])((?:\\\\)*)\\\*$/,

		(groups: string[]): string =>
			// `p2` holds the doubled user backslashes; half of them is `N`.
			(groups[2].length / 2) % 2 === 0
				? // A real wildcard: carry it to `_make` as the marker, so the unescape
					//   steps and the trailing-wildcard rewrite can never mistake it for a
					//   literal `\*` (nor the reverse).
					groups[1] + groups[2] + TRAILING_WILDCARD
				: // A literal star: leave it exactly as it stands for the unescape steps.
					groups[0],
		"*",
	),

	step(
		// unescape, revert step 3 except for back slash
		// For example, if a user escape a '\\*',
		// after step 3, the result will be '\\\\\\*'
		/\\\\\\(?=[$.|*+(){^])/g,
		(): string => ESCAPE,
		ESCAPE + ESCAPE,
	),

	step(
		// '\\\\' -> '\\'
		/\\\\/g,
		(): string => ESCAPE,
		ESCAPE + ESCAPE,
	),

	step(
		// Every real bracket expression -- POSIX classes included -- has already
		//   been held aside by `extractBrackets`, so the only `[` left in the
		//   pattern is an escaped, literal one.

		// `\` is escaped by step 3
		/\\\[([^\]/]*?)(\\*)($|\])/g,

		// '\\[bar]' -> '\\\\[bar\\]'
		(groups: string[]): string => `\\[${groups[1]}${cleanRangeBackSlash(groups[2])}${groups[3]}`,
		"[",
	),

	// ending
	directStep(
		// 'js' will not match 'js.'
		// 'ab' will not match 'abc'

		// WTF!
		// https://git-scm.com/docs/gitignore
		// changes in [2.22.1](https://git-scm.com/docs/gitignore/2.22.1)
		// which re-fixes #24, #38

		// > If there is a separator at the end of the pattern then the pattern
		// > will only match directories, otherwise the pattern can match both
		// > files and directories.

		// 'js*' will not match 'a.js'
		// 'js/' will not match 'a.js'
		// 'js' will match 'a.js' and 'a.js/'
		(source: string, _pattern: string): string => {
			const last = source.charAt(source.length - 1);

			// The pattern is empty, or ends in the pending trailing wildcard the next
			//   step owns. A trailing `*` that is not the marker is a literal star,
			//   which anchors like any other final character.
			if (!last || last === TRAILING_WILDCARD) {
				return source;
			}

			return last === SLASH
				? // foo/ will not match 'foo'
					`${source}$`
				: // foo matches 'foo' and 'foo/'
					`${source}(?=$|\\/$)`;
		},
	),
];

const REGEX_REPLACE_TRAILING_WILDCARD = /(^|\\\/)?\uE000$/;
const MODE_IGNORE = 0;
const MODE_CHECK_IGNORE = 1;
// MODE_IGNORE ('regex') or MODE_CHECK_IGNORE ('checkRegex')
type Mode = number;

// TRAILING_WILD_CARD_REPLACERS[MODE_IGNORE]
const trailingWildcardIgnore = (groups: string[]): string => {
	const p1 = groups[1];
	const prefix = p1
		? // '\^':
			// '/*' does not match EMPTY
			// '/*' does not match everything

			// '\\\/':
			// 'abc/*' does not match 'abc/'
			`${p1}[^/]+`
		: // 'a*' matches 'a'
			// 'a*' matches 'aa'
			"[^/]*";

	return `${prefix}(?=$|\\/$)`;
};

// TRAILING_WILD_CARD_REPLACERS[MODE_CHECK_IGNORE]
const trailingWildcardCheckIgnore = (groups: string[]): string => {
	const p1 = groups[1];
	// When doing `git check-ignore`
	const prefix = p1
		? // '\\\/':
			// 'abc/*' DOES match 'abc/' !
			`${p1}[^/]*`
		: // 'a*' matches 'a'
			// 'a*' matches 'aa'
			"[^/]*";

	return `${prefix}(?=$|\\/$)`;
};

const WILDCARD = "[^\\/]*";

// One token of pinWildcards. The original uses `{wildcard: true}`,
//   `{single}` and `{boundary}` objects; here `kind` tells them apart.
const TOKEN_WILDCARD = 0;
const TOKEN_SINGLE = 1;
const TOKEN_BOUNDARY = 2;

interface WildcardToken {
	kind: number;
	text: string;
}

const token = (kind: number, text: string): WildcardToken => ({ kind, text });

// Where a run of non-slash wildcards is split by single fixed characters --
//   `[^/]*x[^/]*y...` -- the engine has many equivalent ways to lay the
//   input across the wildcards, and on input that does not match it works
//   through all of them, so the time grows with the number of wildcards
//   rather than the length of the path. Every wildcard but the last in such a
//   run can be pinned to stop at the character that follows it, which leaves
//   one way to lay out the input and no rewinding, without changing which
//   paths match: the fixed characters still bound the count, and the last
//   wildcard still absorbs the rest.
//
// The source is read one token at a time -- a wildcard, a single-character
//   piece (a literal, an escape, a class), or a parenthesised group or anchor
//   that ends the run -- so only a genuine wildcard is touched.
const pinWildcards = (source: string): string => {
	if (source.indexOf(WILDCARD) < 0) {
		return source;
	}

	const tokens: WildcardToken[] = [];
	const { length } = source;
	let index = 0;

	while (index < length) {
		const char = source.charAt(index);

		if (source.startsWith(WILDCARD, index)) {
			tokens.push(token(TOKEN_WILDCARD, EMPTY));
			index += WILDCARD.length;
		} else if (char === "[") {
			let end = index + 1;

			if (source.charAt(end) === "^") {
				end++;
			}

			if (source.charAt(end) === "]") {
				end++;
			}

			while (end < length && source.charAt(end) !== "]") {
				end += source.charAt(end) === ESCAPE ? 2 : 1;
			}

			end++;
			tokens.push(token(TOKEN_SINGLE, source.slice(index, end)));
			index = end;
		} else if (char === ESCAPE) {
			tokens.push(token(TOKEN_SINGLE, source.slice(index, index + 2)));
			index += 2;
		} else if (char === "(") {
			let depth = 0;
			let end = index;

			do {
				const at = source.charAt(end);
				if (at === ESCAPE) {
					end++;
				} else if (at === "(") {
					depth++;
				} else if (at === ")") {
					depth--;
				}

				end++;
			} while (end < length && depth > 0);

			// (the original's `'*+?'.indexOf(undefined)` past the end is -1)
			if (end < length && "*+?".indexOf(source.charAt(end)) >= 0) {
				end++;
			}

			tokens.push(token(TOKEN_BOUNDARY, source.slice(index, end)));
			index = end;
		} else if (char === "^" || char === "$") {
			tokens.push(token(TOKEN_BOUNDARY, char));
			index++;
		} else {
			tokens.push(token(TOKEN_SINGLE, char));
			index++;
		}
	}

	let out = EMPTY;
	let run: WildcardToken[] = [];

	// `flush` of the original, inlined as a loop at both of its call sites'
	//   place: see flushRun.
	for (const current of tokens) {
		if (current.kind !== TOKEN_BOUNDARY) {
			run.push(current);
			continue;
		}

		out += flushRun(run);
		run = [];
		out += current.text;
	}

	out += flushRun(run);

	return out;
};

// The original's `flush`, returning what it appends to `out`.
const flushRun = (run: WildcardToken[]): string => {
	let out = EMPTY;
	let lastWildcard = -1;

	for (let at = 0; at < run.length; at++) {
		if (run[at].kind === TOKEN_WILDCARD) {
			lastWildcard = at;
		}
	}

	for (let at = 0; at < run.length; at++) {
		const current = run[at];

		if (current.kind !== TOKEN_WILDCARD) {
			out += current.text;
			continue;
		}

		// A wildcard that is not the last in the run is always immediately
		//   followed by the single character that separates it from the next
		//   one, because a run never holds two wildcards in a row, so it can be
		//   pinned to stop there. The last wildcard stays as it is and takes up
		//   the rest.
		// (Should a wildcard ever follow, the original reads its missing `single`
		//   as `undefined`, and so does this.)
		if (at === lastWildcard) {
			out += WILDCARD;
		} else {
			const next = run[at + 1];
			const single = next.kind === TOKEN_SINGLE ? next.text : UNDEFINED_STRING;
			out += `(?:(?!${single})[^\\/])*`;
		}
	}

	return out;
};

// @param {pattern}
const makeRegexPrefix = (pattern: string): string => {
	const extracted = extractBrackets(pattern);
	const sources = extracted.sources;

	let replaced = extracted.source;

	for (const current of REPLACERS) {
		if (current.isDirect) {
			replaced = current.direct(replaced, pattern);
			continue;
		}

		// A pass whose required character is missing can not match. (The
		//   original also asks `matcher.test` first, to save a rewrite; the
		//   rewrite of a string with no match is the string itself.)
		if (replaced.indexOf(current.required) < 0) {
			continue;
		}

		replaced = replaceWith(replaced, current.matcher, current.replacer);
	}

	// Most patterns hold no bracket expression at all, and then there is
	//   nothing to put back.
	return sources.length
		? replaceWith(replaced, REGEX_RESTORE_PLACEHOLDER, (groups: string[]): string => {
				const held = sources[Number(groups[1])];
				return held === undefined ? UNDEFINED_STRING : held;
			})
		: replaced;
};

// A trailing slash does not stop a pattern being basename-only: it restricts
//   the match to a directory, it does not let the pattern reach across one.
//   Everything else a pattern can hold -- a wildcard, a character class, an
//   escape -- stays inside a single path segment too, so a pattern with no
//   separator in it can only ever describe the last one.
const matchesBasename = (body: string): boolean => {
	const index = body.indexOf(SLASH);

	return index < 0 || index === body.length - 1;
};

// The last segment of a path, keeping a trailing slash, because a pattern that
//   ends in one matches only a directory.
// 'a/b/c.js' -> 'c.js';  'a/b/' -> 'b/';  'c.js' -> 'c.js' (no copy made)
const basenameOf = (path: string): string => {
	const end = path.length - 1;

	const index = lastIndexOfSlash(path, path.charAt(end) === SLASH ? end - 1 : end);

	return index < 0 ? path : path.slice(index + 1);
};

// The parent directory of a path, with its trailing separator, or EMPTY when
//   the path has none.
// 'a/b/c' -> 'a/b/';  'a/b/' -> 'a/';  'a' -> EMPTY;  'a/' -> EMPTY
//
// A path holding an empty segment has to be taken apart, because its
//   ancestors are not prefixes of it: the parent of 'a//b' is 'a/', not
//   'a//', and the parent of '/a/' is nothing at all. Both shapes reach here
//   -- 'a//b' is accepted outright, and `checkIgnore` does not put the path
//   it is given through the relative-path check.
//
// Every other path is a prefix of itself, and cutting one costs a fraction of
//   splitting it into an array and joining that back at every level: 73ns
//   against 207ns.
const parentOf = (path: string): string => {
	if (path.charCodeAt(0) === SLASH_CODE || path.indexOf(DOUBLE_SLASH) >= 0) {
		const slices = path.split(SLASH).filter((slice: string): boolean => slice.length > 0);

		slices.pop();

		return slices.length ? slices.join(SLASH) + SLASH : EMPTY;
	}

	const end = path.length - 1;

	// Look back from before a trailing separator, since that one belongs to the
	//   path itself.
	//
	// A negative place to start would be a trap here: `lastIndexOf` clamps one
	//   to 0 and searches there rather than reporting no match, so '/' would
	//   come back as its own parent and the walk would never end. It cannot
	//   happen -- that is the only path short enough to produce one, and the
	//   test above has already sent it the other way.
	const cut = lastIndexOfSlash(path, path.charCodeAt(end) === SLASH_CODE ? end - 1 : end);

	return cut < 0 ? EMPTY : path.slice(0, cut + 1);
};

// > A blank line matches no files, so it can serve as a separator for readability.
const checkPattern = (pattern: string): boolean =>
	pattern.length > 0 &&
	!REGEX_TEST_BLANK_LINE.test(pattern) &&
	!REGEX_INVALID_TRAILING_BACKSLASH.test(pattern) &&
	// > A line starting with # serves as a comment.
	pattern.indexOf("#") !== 0;

const splitPattern = (pattern: string): string[] =>
	pattern.split(REGEX_SPLITALL_CRLF).filter((line: string): boolean => line.length > 0);

export class IgnoreRule {
	readonly pattern: string;
	readonly negative: boolean;
	readonly body: string;
	readonly ignoreCase: boolean;
	readonly regexPrefix: string;
	// Decided up front: the original works it out lazily only to spare a
	//   defineProperty per rule.
	readonly _basenameOnly: boolean;

	private _regexMade = false;
	private _regex: RegExp = UNUSED_MATCHER;
	private _checkRegexMade = false;
	private _checkRegex: RegExp = UNUSED_MATCHER;

	constructor(pattern: string, body: string, ignoreCase: boolean, negative: boolean, prefix: string) {
		this.pattern = pattern;
		this.negative = negative;
		this.body = body;
		this.ignoreCase = ignoreCase;
		this.regexPrefix = prefix;
		this._basenameOnly = matchesBasename(body);
	}

	get regex(): RegExp {
		if (!this._regexMade) {
			this._regex = this._make(MODE_IGNORE);
			this._regexMade = true;
		}

		return this._regex;
	}

	get checkRegex(): RegExp {
		if (!this._checkRegexMade) {
			this._checkRegex = this._make(MODE_CHECK_IGNORE);
			this._checkRegexMade = true;
		}

		return this._checkRegex;
	}

	regexFor(mode: Mode): RegExp {
		return mode === MODE_IGNORE ? this.regex : this.checkRegex;
	}

	_make(mode: Mode): RegExp {
		const str = pinWildcards(
			replaceWith(
				this.regexPrefix,
				REGEX_REPLACE_TRAILING_WILDCARD,

				// It does not need to bind pattern
				mode === MODE_IGNORE ? trailingWildcardIgnore : trailingWildcardCheckIgnore,
			),
		);

		return newRegExp(str, this.ignoreCase ? "i" : EMPTY);
	}
}

const createRule = (pattern: string, ignoreCase: boolean): IgnoreRule => {
	let negative = false;
	let body = pattern;

	// > An optional prefix "!" which negates the pattern;
	if (body.indexOf("!") === 0) {
		negative = true;
		body = body.slice(1);
	}

	body = body
		// > Put a backslash ("\") in front of the first "!" for patterns that
		// >   begin with a literal "!", for example, `"\!important!.txt"`.
		.replace(REGEX_REPLACE_LEADING_EXCAPED_EXCLAMATION, "!")
		// > Put a backslash ("\") in front of the first hash for patterns that
		// >   begin with a hash.
		.replace(REGEX_REPLACE_LEADING_EXCAPED_HASH, "#");

	const regexPrefix = makeRegexPrefix(body);

	return new IgnoreRule(pattern, body, ignoreCase, negative, regexPrefix);
};

export interface TestResult {
	ignored: boolean;
	unignored: boolean;
	rule?: IgnoreRule;
}

class RuleManager {
	private _ignoreCase: boolean;
	_rules: IgnoreRule[] = [];
	private _added = false;

	// How many of the rules git would tag `EXC_FLAG_NODIR`.
	//
	// The scan uses it to decide, once for the whole set, whether handing
	//   those rules the basename is worth what it costs the others. The
	//   shortcut saves a full-path scan on every rule it applies to and costs
	//   a check on every rule it does not, so a set where almost nothing is
	//   basename-only comes out behind -- a 955 pattern set with 44 of them
	//   measured 19% slower with the shortcut always on.
	//
	// Deciding this by measurement rather than by meaning is safe: a
	//   basename-only pattern gives the very same answer against the whole
	//   path, it just takes longer to say so. The choice can only change how
	//   fast the scan runs, never what it returns.
	_basenameCount = 0;

	constructor(ignoreCase: boolean) {
		this._ignoreCase = ignoreCase;
	}

	_add(pattern: string): void {
		if (checkPattern(pattern)) {
			const rule = createRule(pattern, this._ignoreCase);
			this._added = true;
			this._rules.push(rule);

			if (rule._basenameOnly) {
				this._basenameCount++;
			}
		}
	}

	// @param {Array<string> | string} pattern
	add(pattern: string | readonly string[]): boolean {
		this._added = false;

		const patterns: readonly string[] = typeof pattern === "string" ? splitPattern(pattern) : pattern;
		for (const each of patterns) {
			this._add(each);
		}

		return this._added;
	}

	// Test one single path without recursively checking parent directories
	//
	// - checkUnignored `boolean` whether should check if the path is unignored,
	//   setting `checkUnignored` to `false` could reduce additional
	//   path matching.
	// - check `string` either `MODE_IGNORE` or `MODE_CHECK_IGNORE`

	// @returns {TestResult} true if a file is ignored
	test(path: string, checkUnignored: boolean, mode: Mode): TestResult {
		let ignored = false;
		let unignored = false;
		let matchedRule: IgnoreRule | null = null;

		// Most of a .gitignore is patterns with no slash in them, and running
		//   those against the whole path makes the regular expression engine walk
		//   every directory name on the way to the only segment that could match.
		//   Handing them the basename instead is what git does, and it is where
		//   the time in a directory walk goes: the rule scan was two thirds of it.
		const rules = this._rules;
		const { length } = rules;

		const shortcut = this._basenameCount * 2 >= length;

		const basename = shortcut ? basenameOf(path) : path;

		for (let index = 0; index < length; index++) {
			const rule = rules[index];
			const { negative } = rule;

			//          |           ignored : unignored
			// -------- | ---------------------------------------
			// negative |   0:0   |   0:1   |   1:0   |   1:1
			// -------- | ------- | ------- | ------- | --------
			//     0    |  TEST   |  TEST   |  SKIP   |    X
			//     1    |  TESTIF |  SKIP   |  TEST   |    X

			// - SKIP: always skip
			// - TEST: always test
			// - TESTIF: only test if checkUnignored
			// - X: that never happen
			const skip =
				(unignored === negative && ignored !== unignored) ||
				(negative && !ignored && !unignored && !checkUnignored);

			if (skip) {
				continue;
			}

			const regex = rule.regexFor(mode);
			if (regex.test(shortcut && rule._basenameOnly ? basename : path)) {
				ignored = !negative;
				unignored = negative;

				matchedRule = negative ? null : rule;
			}
		}

		const ret: TestResult = {
			ignored,
			unignored,
		};

		if (matchedRule !== null) {
			ret.rule = matchedRule;
		}

		return ret;
	}
}

// > pathname should be a `path.relative()`d one
//
// The same thing `REGEX_TEST_INVALID_PATH` says, spelled out: a path is not
//   relative if it begins with a separator, or with `./` or `../`, or is
//   nothing but `.` or `..`. Every match is decided by the first three
//   characters, and this runs on every path handed to the library -- where it
//   was 55% of a cached lookup, more than the cache lookup itself.
const isNotRelative = (path: string): boolean => {
	const first = path.charCodeAt(0);

	if (first === SLASH_CODE) {
		return true;
	}

	if (first !== DOT_CODE) {
		return false;
	}

	// '.'
	if (path.length === 1) {
		return true;
	}

	const second = path.charCodeAt(1);

	// './'
	if (second === SLASH_CODE) {
		return true;
	}

	if (second !== DOT_CODE) {
		return false;
	}

	// '..' or '../'
	return path.length === 2 || path.charCodeAt(2) === SLASH_CODE;
};

// Windows
// --------------------------------------------------------------
// The original swaps `checkPath.convert` and `checkPath.isNotRelative` for
//   these at load time (`setupWindows`); here both are decided by this flag.
const IS_WINDOWS = process.platform === "win32";

/* eslint no-control-regex: "off" */
const REGEX_TEST_WINDOWS_UNC = /^\\\\\?\\/;
// (the original has the `u` flag; it changes nothing for a class of BMP characters)
const REGEX_TEST_WINDOWS_INVALID = /["<>|\u0000-\u001F]+/;
// 'C:\\foo'     <- 'C:\\foo' has been converted to 'C:/'
// 'd:\\foo'
const REGEX_TEST_WINDOWS_PATH_ABSOLUTE = /^[a-z]:\//i;

// checkPath.convert
const convertPath = (p: string): string => {
	if (!IS_WINDOWS) {
		return p;
	}

	return REGEX_TEST_WINDOWS_UNC.test(p) || REGEX_TEST_WINDOWS_INVALID.test(p) ? p : p.replace(/\\/g, "/");
};

// checkPath.isNotRelative
const checkIsNotRelative = (path: string): boolean =>
	IS_WINDOWS ? REGEX_TEST_WINDOWS_PATH_ABSOLUTE.test(path) || isNotRelative(path) : isNotRelative(path);

// checkPath with `throwError` (doThrow true) or `RETURN_FALSE` (doThrow false)
const checkPath = (path: string, originalPath: string, doThrow: boolean): boolean => {
	// We don't know if we should ignore EMPTY, so throw
	if (!path) {
		if (doThrow) {
			throw new TypeError(`path must not be empty`);
		}
		return false;
	}

	// Check if it is a relative path
	if (checkIsNotRelative(path)) {
		const r = "`path.relative()`d";
		if (doThrow) {
			throw new RangeError(`path should be a ${r} string, but got "${originalPath}"`);
		}
		return false;
	}

	return true;
};

export interface Options {
	ignorecase?: boolean;
	// For compatibility
	ignoreCase?: boolean;
	allowRelativePaths?: boolean;
}

export class Ignore {
	private _rules: RuleManager;
	private _strictPathCheck: boolean;
	// A cache for the result of `.ignores()`
	private _ignoreCache = new Map<string, TestResult>();
	// A cache for the result of `.test()`
	private _testCache = new Map<string, TestResult>();

	constructor(options?: Options) {
		const ignorecase = options?.ignorecase ?? true;
		const ignoreCase = options?.ignoreCase ?? ignorecase;
		const allowRelativePaths = options?.allowRelativePaths ?? false;

		this._rules = new RuleManager(ignoreCase);
		this._strictPathCheck = !allowRelativePaths;
		this._initCache();
	}

	_initCache(): void {
		this._ignoreCache = new Map<string, TestResult>();
		this._testCache = new Map<string, TestResult>();
	}

	add(pattern: string | readonly string[]): this {
		if (this._rules.add(pattern)) {
			// Some rules have just added to the ignore,
			//   making the behavior changed,
			//   so we need to re-initialize the result cache
			this._initCache();
		}

		return this;
	}

	// legacy
	addPattern(pattern: string | readonly string[]): this {
		return this.add(pattern);
	}

	// @returns {TestResult}
	_test(originalPath: string, cache: Map<string, TestResult>, checkUnignored: boolean): TestResult {
		const path =
			originalPath &&
			// Supports nullable path
			convertPath(originalPath);

		checkPath(path, originalPath, this._strictPathCheck);

		return this._t(path, cache, checkUnignored);
	}

	checkIgnore(path: string): TestResult {
		// If the path doest not end with a slash, `.ignores()` is much equivalent
		//   to `git check-ignore`
		if (path.charCodeAt(path.length - 1) !== SLASH_CODE) {
			return this.test(path);
		}

		const parentPath = parentOf(path);

		if (parentPath) {
			const parent = this._t(parentPath, this._testCache, true);

			if (parent.ignored) {
				return parent;
			}
		}

		return this._rules.test(path, false, MODE_CHECK_IGNORE);
	}

	_t(
		// The path to be tested
		path: string,

		// The cache for the result of a certain checking
		cache: Map<string, TestResult>,

		// Whether should check if the path is unignored
		checkUnignored: boolean,
	): TestResult {
		const cached = cache.get(path);
		if (cached !== undefined) {
			return cached;
		}

		const parentPath = parentOf(path);

		// If the path contains a parent directory, check the parent first
		let result: TestResult;
		if (parentPath) {
			const parent = this._t(parentPath, cache, checkUnignored);
			// > It is not possible to re-include a file if a parent directory of
			// >   that file is excluded.
			result = parent.ignored ? parent : this._rules.test(path, checkUnignored, MODE_IGNORE);
		} else {
			result = this._rules.test(path, checkUnignored, MODE_IGNORE);
		}

		cache.set(path, result);
		return result;
	}

	ignores(path: string): boolean {
		return this._test(path, this._ignoreCache, false).ignored;
	}

	createFilter(): (path: string) => boolean {
		return (path: string): boolean => !this.ignores(path);
	}

	filter(paths: readonly string[]): string[] {
		const kept: string[] = [];
		for (const path of paths) {
			if (!this.ignores(path)) {
				kept.push(path);
			}
		}
		return kept;
	}

	// @returns {TestResult}
	test(path: string): TestResult {
		return this._test(path, this._testCache, true);
	}
}

const ignore = (options?: Options): Ignore => new Ignore(options);

export const isPathValid = (path: string): boolean => checkPath(path && convertPath(path), path, false);

export default ignore;

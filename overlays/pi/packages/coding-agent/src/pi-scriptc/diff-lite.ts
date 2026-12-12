// diff-lite: the native profile's stand-in for the npm package `diff` (8.0.4). It re-exports the real package
// unchanged and replaces only `formatPatch` with a port of diff@8.0.4 libesm/patch/create.js formatPatch.
//
// Why: in the real formatPatch, `hunk.oldStart -= 1` / `hunk.newStart -= 1` (the unified-diff quirk for a hunk
// with 0 old or new lines) is a compound assignment scriptc 0.5.2 does not compile for the hunk type Pi passes
// (SC1090), so it is a runtime fence that throws. Pi's edit tool reaches it through generateEditDiff
// (core/tools/edit-diff.ts) whenever an edit empties its diff window, e.g. deleting the whole content of a file:
// natively the edit failed with the fence's error. The `Array.isArray(patch)` branch (patch.length / patch.map
// on the single-patch type) was a fence too. The port below writes the same fields with a plain assignment.
//
// Not replaced: createTwoFilesPatch / createPatch still call the real package's internal formatPatch, so a
// generated patch with an empty side still hits the fence there. The worker does not reach them (Pi only uses
// them in generateUnifiedPatch, an SDK export); route them through this formatPatch if that changes.
//
// Ported from jsdiff (https://github.com/kpdecker/jsdiff), BSD-3-Clause:
// Copyright (c) 2009-2015, Kevin Decker <kpdecker@gmail.com>. All rights reserved.
// Redistribution and use in source and binary forms, with or without modification, are permitted provided that
// the following conditions are met: redistributions of source code must retain the above copyright notice, this
// list of conditions and the following disclaimer; redistributions in binary form must reproduce the above
// copyright notice, this list of conditions and the following disclaimer in the documentation and/or other
// materials provided with the distribution; neither the name of Kevin Decker nor the names of its contributors
// may be used to endorse or promote products derived from this software without specific prior written
// permission. THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR
// IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A
// PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE LIABLE FOR ANY
// DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO,
// PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
// CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR
// OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

// "diff/lib/index.js" is the package's own subpath export of libesm/index.js; tsconfig "paths" maps only the bare
// "diff" specifier to this file, so this import reaches the real package.
import { type HeaderOptions, INCLUDE_HEADERS, type StructuredPatch } from "diff/lib/index.js";

export * from "diff/lib/index.js";

/**
 * creates a unified diff patch.
 * @param patch either a single structured patch object (as returned by `structuredPatch`) or an array of them (as returned by `parsePatch`)
 */
export function formatPatch(patch: StructuredPatch | StructuredPatch[], headerOptions?: HeaderOptions): string {
	const options: HeaderOptions = headerOptions ? headerOptions : INCLUDE_HEADERS;
	if (Array.isArray(patch)) {
		if (patch.length > 1 && !options.includeFileHeaders) {
			throw new Error(
				"Cannot omit file headers on a multi-file patch. " +
					"(The result would be unparseable; how would a tool trying to apply " +
					"the patch know which changes are to which file?)",
			);
		}
		return patch.map((p: StructuredPatch): string => formatPatch(p, options)).join("\n");
	}
	return formatSinglePatch(patch, options);
}

function formatSinglePatch(patch: StructuredPatch, headerOptions: HeaderOptions): string {
	const ret: string[] = [];
	if (headerOptions.includeIndex && patch.oldFileName == patch.newFileName) {
		ret.push("Index: " + patch.oldFileName);
	}
	if (headerOptions.includeUnderline) {
		ret.push("===================================================================");
	}
	if (headerOptions.includeFileHeaders) {
		ret.push("--- " + patch.oldFileName + (typeof patch.oldHeader === "undefined" ? "" : "\t" + patch.oldHeader));
		ret.push("+++ " + patch.newFileName + (typeof patch.newHeader === "undefined" ? "" : "\t" + patch.newHeader));
	}
	for (let i = 0; i < patch.hunks.length; i++) {
		const hunk = patch.hunks[i];
		// Unified Diff Format quirk: If the chunk size is 0,
		// the first number is one lower than one would expect.
		// https://www.artima.com/weblogs/viewpost.jsp?thread=164293
		// Like the package, this writes the adjusted start back into the hunk (callers can observe it).
		if (hunk.oldLines === 0) {
			hunk.oldStart = hunk.oldStart - 1;
		}
		if (hunk.newLines === 0) {
			hunk.newStart = hunk.newStart - 1;
		}
		ret.push("@@ -" + hunk.oldStart + "," + hunk.oldLines + " +" + hunk.newStart + "," + hunk.newLines + " @@");
		for (const line of hunk.lines) {
			ret.push(line);
		}
	}
	return ret.join("\n") + "\n";
}

// One operation per process. Use Pi's original codecs and keep binary input off the command line.
import { buffer } from "node:stream/consumers";
import { convertImageBytesToPng } from "../../upstream/pi/packages/coding-agent/src/utils/image-convert.ts";
import { resizeImageInProcess } from "../../upstream/pi/packages/coding-agent/src/utils/image-resize-core.ts";

async function main() {
	const input = await buffer(process.stdin);
	const [, , operation, options] = process.argv;
	if (operation === "convert") {
		const png = await convertImageBytesToPng(input);
		if (png) process.stdout.write(Buffer.from(png).toString("base64"));
	} else {
		const result = await resizeImageInProcess(input, operation, JSON.parse(options));
		if (result) process.stdout.write(JSON.stringify(result));
	}
}

void main();

// Makes the fixed recordings. Add --force after changing the voice speed or to re-record everything.
import { writeFile } from 'node:fs/promises';
import { loadConfig } from '../src/config.js';
import { createTts } from '../src/tts.js';
import { mulawToWav } from '../src/audio.js';
const tts = createTts(loadConfig());
const built = await tts.buildLines({ force: process.argv.includes('--force') });
for (const code of Object.keys(tts.texts)) await writeFile(tts.lineFile(code).replace(/\.ulaw$/, '.wav'), mulawToWav(await tts.line(code)));
console.log(`Built ${built.length} recordings. Listen to the .wav files in the data/lines folder before going live.`);

import test from 'node:test';
import assert from 'node:assert/strict';
import {keyOutBackdrop} from '../server/src/sticker-image.ts';

for (const bg of [[255,1,205], [255,0,255], [0,255,0]]) {
  test('enclosed holes, noisy hole, fuchsia, pink and purple patches on ' + bg, () => {
    const data = new Uint8Array(120 * 120 * 4);
    function fill(x, y, width, height, color) {
      for (let i = x; i < x+width; i++) for (let j = y; j < y+height; j++)
        data.set([...color,255], 4 * (120 * j + i));
    }
    fill(0,0,120,120,bg);
    fill(10,10,100,100,[251,251,251]);
    fill(14,14,92,92,[10,10,15]);
    fill(20,20,18,18,bg);
    fill(42,20,18,18,bg[1]===255 ? [35,255,35] : [bg[0],bg[1]+48,bg[2]]);
    fill(20,50,18,18,[242,24,bg[1]===255 ? 195 : bg[2]-10]);
    fill(38,50,18,18,[210,32,190]);
    fill(66,50,18,18,[234,147,181]);
    fill(66,80,18,18,[140,38,190]);
    const out=keyOutBackdrop({width:120,height:120,data}, bg[1]===255 ? "green" : "magenta");
    assert(out);
    const alpha=(x,y)=>out.data[4*((y-4)*out.width+x-4)+3];
    assert.deepEqual([alpha(29,29),alpha(51,29),alpha(29,59),alpha(47,59),alpha(75,59),alpha(75,89)],[0,0,255,255,255,255]);
  });
}

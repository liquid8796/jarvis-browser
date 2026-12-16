import test from 'node:test';
import assert from 'node:assert/strict';
test('reject_unknown_kind_and_payload_above_64KiB', async()=>{
 const { parseControl }=await import('../packages/protocol/src/index.js');
 const base={generation:4,seq:1,tabId:'tab-1',viewportSeq:3};
 assert.throws(()=>parseControl({...base,kind:'cdp.send',expression:'no'}));
 assert.throws(()=>parseControl({...base,kind:'text',text:'é'.repeat(33_000)}));
 assert.deepEqual(parseControl({...base,kind:'text',text:'Tiếng Việt'}),{...base,kind:'text',text:'Tiếng Việt'});
 assert.throws(()=>parseControl({...base,kind:'text',text:'a',script:'no'}));
 assert.throws(()=>parseControl(JSON.stringify({...base,kind:'text',text:'é'.repeat(33_000)})));
});
test('clipboard_limit_counts_the_decoded_utf8_text_not_json_escaping',async()=>{
 const { parseControl }=await import('../packages/protocol/src/index.js');
 const text='\r\n'.repeat(32*1024);
 const msg={generation:4,seq:1,tabId:'tab-1',viewportSeq:3,kind:'clipboard.paste',reqId:'f1',text};
 assert.deepEqual(parseControl(JSON.stringify(msg)),msg);
 assert.throws(()=>parseControl(JSON.stringify({...msg,text:text+'x'})));
});
test('reject_oversize_frames',async()=>{
 const { encodeFrame }=await import('../packages/protocol/src/index.js');
 const h={generation:1,frameSeq:2,tabId:'a',viewportSeq:1,width:800,height:600};
 assert.throws(()=>encodeFrame(h,Buffer.alloc(2*1024*1024+1)));
 const jpeg=Buffer.from([0xff,0xd8,0xff,0xd9]); const binary=encodeFrame(h,jpeg); const len=binary.readUInt32BE();
 assert.deepEqual(JSON.parse(binary.subarray(4,4+len).toString('utf8')),h);
 assert.deepEqual(binary.subarray(4+len),jpeg);
});

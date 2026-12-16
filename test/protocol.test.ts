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
test('image_paste_upload_chunks_and_worker_form_are_bounded_png',async()=>{
 const {parseControl,decodeUploadChunk,parseWorkerImage,UPLOAD_CHUNK}=await import('../packages/protocol/src/index.js');
 const base={generation:4,seq:1,tabId:'tab-1',viewportSeq:3,reqId:'r1'};
 assert.deepEqual(parseControl({...base,kind:'clipboard.image',uploadId:'u-1'}),{...base,kind:'clipboard.image',uploadId:'u-1'});
 assert.throws(()=>parseControl({...base,kind:'clipboard.image',uploadId:'u-1',png:'AAAA'}));
 const chunk=(header:object,bytes:Buffer)=>{const h=Buffer.from(JSON.stringify(header));const n=Buffer.alloc(4);n.writeUInt32BE(h.length);return Buffer.concat([n,h,bytes]);};
 const head={uploadId:'u-1',index:0,total:1,size:3};
 assert.deepEqual(decodeUploadChunk(chunk(head,Buffer.from('abc'))).bytes,Buffer.from('abc'));
 for(const bad of [{...head,index:1},{...head,extra:1},{...head,uploadId:'bad id'}])assert.throws(()=>decodeUploadChunk(chunk(bad,Buffer.from('abc'))));
 assert.throws(()=>decodeUploadChunk(chunk({...head,size:UPLOAD_CHUNK+1},Buffer.alloc(UPLOAD_CHUNK+1))));
 const png=Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]),Buffer.from('fixture')]);
 assert.deepEqual(parseWorkerImage({...base,kind:'clipboard.image',png:png.toString('base64')}).png,png);
 assert.throws(()=>parseWorkerImage({...base,kind:'clipboard.image',png:Buffer.from('GIF89a-fixture').toString('base64')}));
});

test('browser_ui_commands_are_fixed_shapes_with_bounded_fields',async()=>{
 const {parseControl}=await import('../packages/protocol/src/index.js');
 const tab={generation:4,seq:1,tabId:'tab-1'},input={...tab,viewportSeq:3};
 for(const m of [{...tab,kind:'zoom',action:'in'},{...tab,kind:'find',query:'Việt',forward:true,again:false},{...tab,kind:'find.stop',select:true},{...tab,kind:'stop'},
   {generation:4,seq:1,kind:'tab.new',url:'example.com',background:true},{generation:4,seq:1,kind:'tab.reopen'},{...tab,kind:'reload',hard:true},
   {...input,kind:'clipboard.cut',reqId:'c1'},{...input,kind:'clipboard.paste',reqId:'p1',text:'x',plain:true},
   {...input,kind:'pointer',action:'down',x:.5,y:.5,button:'left',buttons:1,clickCount:1,modifiers:10},
   {...input,kind:'wheel',x:.5,y:.5,deltaX:0,deltaY:-100,modifiers:2},{...input,kind:'key',action:'down',key:'a',code:'KeyA',modifiers:0,repeat:false,text:'a'}])
  assert.deepEqual(parseControl(m),m);
 assert.throws(()=>parseControl({...tab,kind:'zoom',action:'set'}));
 assert.throws(()=>parseControl({...tab,kind:'find',query:'x'.repeat(1025),forward:true,again:false}));
 assert.throws(()=>parseControl({...tab,kind:'find',query:'a',forward:true,again:false,expression:'alert(1)'}));
 assert.throws(()=>parseControl({...input,kind:'pointer',action:'down',x:.5,y:.5,button:'left',buttons:1,clickCount:1,modifiers:16}));
 assert.throws(()=>parseControl({...input,kind:'key',action:'down',key:'a',code:'KeyA',modifiers:0,repeat:false,text:'x'.repeat(17)}));
});
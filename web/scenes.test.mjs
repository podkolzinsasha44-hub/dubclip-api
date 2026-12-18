import test from "node:test";
import assert from "node:assert/strict";
import { BUILTIN_SCENES,restoreScene,paintScene } from "./src/lib/zalipalka.ts";
import { ZALIPALKA_PRESETS } from "./src/lib/scenes.ts";
import { decodeTemplateParam } from "./src/lib/studioStorage.ts";
test("gallery and engine expose exactly eight scenes and the local video option",()=>{
  assert.deepEqual([...BUILTIN_SCENES],["prism","cascade","mills","territory","plinko","rings","grow","bricks"]);
  assert.deepEqual(ZALIPALKA_PRESETS.map(s=>s.id),[...BUILTIN_SCENES,"custom"]);
  assert.equal(restoreScene("custom"),"custom");
  for(const id of BUILTIN_SCENES)assert.equal(restoreScene(id),id);
});
test("removed presets open safely in older templates",()=>{
  for(const id of ["orbit","slicer","duel","pendulum","gravity","hex","spiral","billiards","domino"]){
    assert.equal(restoreScene(id),"mills");
    assert.equal(decodeTemplateParam(btoa(JSON.stringify({z:id,l:"split"})))?.zalipalkaMode,"mills");
  }
});
test("all built-in previews produce finite drawing coordinates",()=>{
  for (const preset of BUILTIN_SCENES){
    let calls=0;
    const ctx=new Proxy({}, {get(target,key){
      if(key in target)return target[key];
      return (...args)=>{calls++;for(const a of args)if(typeof a==="number")assert.ok(Number.isFinite(a),preset);return {addColorStop(){}}};
    }});
    paintScene({width:216,height:186,getContext:()=>ctx},{preset,palette:"rainbow",speed:"normal"});
    assert.ok(calls>5,preset);
  }
});

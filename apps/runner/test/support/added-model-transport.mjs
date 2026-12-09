import assert from "node:assert/strict";

globalThis.fetch=async(url,init)=>{
  const request=new Request(url,init);
  assert.equal(request.url,"https://api.anthropic.com/v1/messages");
  assert.equal(request.headers.get("authorization"),"Bearer fixture-access");
  const message=await request.json();
  const input=JSON.parse(message.messages[0].content);
  const {files,claims,verifiedAdditions}=input;
  assert.ok(message.system.includes("verifiedAdditions"));
  assert.equal(verifiedAdditions.length,1);
  const addition=verifiedAdditions[0];
  const file=files.findIndex(file=>file.path==="cart.ts"&&file.ref==="head");
  assert.equal(addition.file,file);
  assert.equal(addition.path,"cart.ts");
  assert.equal(addition.head,files[file].sha);
  assert.match(addition.mergeBase,/^[a-f0-9]{40,64}$/);
  assert.equal(addition.absence,"verified");
  assert.ok(!files.some(file=>file.path==="cart.ts"&&file.ref==="merge_base"));
  assert.ok(files.some(file=>file.path==="docs/plan.md"&&file.ref==="base"&&file.text.includes("empty cart is zero")));
  assert.ok(!files.some(file=>file.path==="docs/plan.md"&&file.ref==="head"));
  const cause={file,line:1,quote:files[file].text.trim()};
  const clean=cause.quote.includes(", 0)");
  const candidate={title:"Added empty-cart API throws",severity:"medium",cause,prior:null,
    trigger:"Call the new subtotal API with an empty cart.",impact:"Array reduction throws before returning zero.",fix:"Pass zero as the initial accumulator."};
  const value=claims?{decisions:[{
    index:0,verdict:clean?"reject":"accept",reason:clean?"The explicit zero initial value satisfies the empty-cart invariant.":"The new public export has no empty-array guard or reduction initial value.",
    cause,prior:null,introduced:true,trigger:"Invoke the newly exported subtotal([]) API.",impact:"The newly added API throws a TypeError for empty arrays.",
    counterEvidence:"The approved base plan allows empty carts and the entire head function contains no guard or initial value.",
  }]}:{candidates:[candidate],incomplete:false};
  return Response.json({stop_reason:"end_turn",content:[{type:"text",text:JSON.stringify(value)}]});
};

// Fetch the boundary second again because Twitch can cut a page mid-second.
export async function archiveChat(id, offset, signal, request) {
  const rows = [];
  let gap = false;
  const query = `query($id:ID!,$off:Int!){
    video(id:$id){comments(contentOffsetSeconds:$off){pageInfo{hasNextPage} edges{node{
      contentOffsetSeconds message{fragments{text}}
    }}}}}`;
  for (let page = 0; page < 8; page++) {
    const json = await request({query,variables:{id,off:offset}},signal);
    const comments = json.data?.video?.comments;
    if (json.errors?.length || !comments?.edges) {
      if (!json.errors?.length && comments === null) return {rows,done:true,gap:true};
      throw Error("Chat unavailable");
    }
    const more = comments.pageInfo?.hasNextPage;
    const last = Math.floor(comments.edges.at(-1)?.node?.contentOffsetSeconds);
    if (more && !Number.isFinite(last)) throw Error("Chat stalled");
    if (more && last <= offset) gap = true;
    const next = Math.max(last,offset+1);
    for (const {node} of comments.edges) {
      const at = Number(node?.contentOffsetSeconds);
      if (!Number.isFinite(at) || at < offset || (more && at >= next)) continue;
      const text = (node.message?.fragments || []).map(x=>x.text || "").join("")
        .replace(/https?:\/\/\S+|www\.\S+|\S+@\S+|@\S+|\+?\d[\d ()-]{6,}\d/giu," ")
        .replace(/[<>|\x00-\x1f]/g," ").replace(/\s+/g," ").trim();
      if (text) rows.push({at,text});
    }
    if (!more) return {rows,done:true,gap};
    offset = next;
  }
  return {rows,offset,gap,done:false};
}

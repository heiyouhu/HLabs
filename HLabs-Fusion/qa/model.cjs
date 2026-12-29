const http = require("http");
http
  .createServer(async (req, res) => {
    let text = "";
    for await (let chunk of req) text += chunk;
    if (!text) return res.end("{}");
    let body = JSON.parse(text);
    console.log(
      req.url,
      body.messages?.length,
      body.tools
        ?.filter((x) =>
          ["write", "bash", "edit", "read"].includes(x.function.name),
        )
        .map((x) => [
          x.function.name,
          Object.keys(x.function.parameters.properties),
        ]),
      text.includes("FUSION_FAKE_SECRET") ? "LEAK" : "safe",
    );
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    function push(delta, finish_reason = null) {
      res.write(
        "data: " +
          JSON.stringify({
            object: "chat.completion.chunk",
            model: "fusion-fixture",
            id: "chatcmpl-demo",
            created: Math.floor(Date.now() / 1000),
            choices: [{ delta, index: 0, finish_reason }],
          }) +
          "\n\n",
      );
    }
    if (body.tools && text.includes("SLOW_FIXTURE"))
      await new Promise((r) => setTimeout(r, 4500));
    let results = body.messages.filter((x) => x.role === "tool");
    if (
      body.tools &&
      text.includes("排查当前工作区中 main.js 的 ReferenceError") &&
      results.length < 3
    ) {
      const [name, values] = [
        ["read", { file_path: "main.js" }],
        [
          "edit",
          {
            file_path: "main.js",
            old_string: "return count + 1",
            new_string: "return value + 1",
          },
        ],
        ["bash", { command: "npm test", description: "运行示例项目测试" }],
      ][results.length];
      console.log("fixture request", name);
      push({
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: "call-fix-" + results.length,
            type: "function",
            function: { name, arguments: JSON.stringify(values) },
          },
        ],
      });
      push({}, "tool_calls");
      return res.end("data: [DONE]\n\n");
    }
    if (
      body.tools &&
      !results.length &&
      (text.includes("TEST_WRITE") || text.includes("TEST_ASK"))
    ) {
      const name = text.includes("TEST_ASK") ? "bash" : "write";
      const values =
        name === "write"
          ? { file_path: "note.txt", content: "HLabs fixture verified" }
          : { command: "echo approved", description: "核对一次性授权" };
      push({
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: "call-local-1",
            type: "function",
            function: { name, arguments: JSON.stringify(values) },
          },
        ],
      });
      push({}, "tool_calls");
      return res.end("data: [DONE]\n\n");
    }
    if (results.length)
      console.log("tool result", JSON.stringify(results.at(-1)).slice(0, 470));
    push({ role: "assistant", content: "本机测试完成。" });
    push({}, "stop");
    res.end("data: [DONE]\n\n");
  })
  .listen(39632, "127.0.0.1");

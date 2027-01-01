import { expect, test } from "vitest";
import { parseChatGptExportClientSide } from "./exportParser";

const laneOf = (text: string) =>
  parseChatGptExportClientSide(
    JSON.stringify([{ id: "c", title: "Chat", mapping: { a: { message: { author: { role: "user" }, content: { parts: [text] } } } } }]),
  )[0].detectedLane;

test.each(["你呢？沒關係，我在旁邊等。", "食物和飲料都在這邊，你要哪邊？", "這個係數是什麼？沒關係。", "在香港怎麼說謝謝？\n謝謝你。\n不客氣。\n「唔該」是粵語。\n我們說國語。", "今天下午三點解散。", "這一點解釋得很清楚。\n下午三點解散。", "小心，這碗飯未煮熟。"])("%s is Mandarin", (text) => {
  expect(laneOf(text)).toBe("mandarin");
});

test.each(["呢個係邊個㗎？", "你食飯未呀？我喺度等你。", "唔緊要，聽日先去。佢哋都係。", "你喺邊？", "你食咩？飲咩？", "你食飯未？飲茶未？"])("%s is Cantonese", (text) => {
  expect(laneOf(text)).toBe("cantonese");
});

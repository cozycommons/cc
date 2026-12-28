import { expect, test } from "vitest";
import { parseChatGptExportClientSide } from "./exportParser";

const laneOf = (text: string) =>
  parseChatGptExportClientSide(
    JSON.stringify([{ id: "c", title: "Chat", mapping: { a: { message: { author: { role: "user" }, content: { parts: [text] } } } } }]),
  )[0].detectedLane;

test.each(["你呢？沒關係，我在旁邊等。", "食物和飲料都在這邊，你要哪邊？", "這個係數是什麼？沒關係。"])("%s is Mandarin", (text) => {
  expect(laneOf(text)).toBe("mandarin");
});

test.each(["呢個係邊個㗎？", "你食飯未呀？我喺度等你。", "唔緊要，聽日先去。佢哋都係。"])("%s is Cantonese", (text) => {
  expect(laneOf(text)).toBe("cantonese");
});

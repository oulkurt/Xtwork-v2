import { createCompatIcon } from "./runtime.mjs";
import fileText from "kubai-icons/icons/file-text";
import lightbulb from "kubai-icons/icons/lightbulb";
import messageCircle from "kubai-icons/icons/message-circle";
import search from "kubai-icons/icons/search";

export const HERO_ICONS = Object.freeze({
  "file-text": createCompatIcon(fileText),
  lightbulb: createCompatIcon(lightbulb),
  "message-circle": createCompatIcon(messageCircle),
  search: createCompatIcon(search),
});

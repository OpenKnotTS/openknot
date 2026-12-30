import type { FrameLocator } from "playwright-core";

/** The dropdown that picks the kind of a category, in the page that Studio is shown in. */
const picker = (studio: FrameLocator) => studio.locator("#kind-picker");

/** What the dropdown has chosen: the pick, which is empty for All. */
export const pickerValue = (studio: FrameLocator) => picker(studio).getAttribute("data-value");

/** Choose a kind by its pick, which is empty for All, as a person does: open the dropdown, and click it. */
export async function choosePick(studio: FrameLocator, pick: string) {
  await picker(studio).locator(".picker-button").click();
  await picker(studio).locator(`[role="option"][data-value="${pick}"]`).click();
}

/** What the dropdown lists, All first: its options are read open, and it is closed again. */
export async function pickLabels(studio: FrameLocator) {
  await picker(studio).locator(".picker-button").click();
  const labels = await picker(studio).locator('[role="option"]').allInnerTexts();
  await picker(studio).locator(".picker-button").click();
  return labels;
}

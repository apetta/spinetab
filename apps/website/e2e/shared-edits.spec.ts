import { expect, test } from "@playwright/test";

const path = "/docs/examples/shared-edits/";

test("a save refreshes both tabs without replacing the other selection", async ({
	page,
	context,
}) => {
	await page.emulateMedia({ reducedMotion: "reduce" });
	await page.goto("/");
	await page.getByRole("link", { name: "Try a save in two tabs" }).click();
	const first = page.locator("#shared-edits");
	await expect(first.locator("output")).toHaveText("Planned");
	const opened = context.waitForEvent("page");
	await page.getByRole("link", { name: "Open a second tab" }).click();
	const other = await opened;
	const second = other.locator("#shared-edits");
	await expect(second.locator("output")).toHaveText("Planned");
	await second.getByRole("combobox").selectOption("Complete");
	await second.getByRole("combobox").focus();
	await other.keyboard.press("Tab");
	await expect(second.getByRole("button")).toBeFocused();
	await other.keyboard.press("Enter");
	await expect(second.locator("output")).toHaveText("Complete");
	await page.bringToFront();
	await expect(first.locator("output")).toHaveText("Complete");
	await expect(first.getByRole("combobox")).toHaveValue("In progress");
	await first.getByRole("button").click();
	await expect(first.locator("output")).toHaveText("In progress");
	await other.bringToFront();
	await expect(second.locator("output")).toHaveText("In progress");
	await expect(second.getByRole("combobox")).toHaveValue("Complete");
	await other.reload();
	await expect(second.locator("output")).toHaveText("In progress");
});

for (const feature of ["SharedWorker", "localStorage"]) {
	test(`the example explains unavailable ${feature}`, async ({ page }) => {
		await page.addInitScript((name) => {
			Object.defineProperty(window, name, { value: undefined });
		}, feature);
		await page.goto(path);
		const form = page.locator("#shared-edits");
		await expect(form.locator("p")).toContainText(
			feature === "SharedWorker" ? "SharedWorker" : "site storage",
		);
		await expect(form.getByRole("button")).toBeDisabled();
	});
}

import { chromium, expect as playwrightExpect } from '@playwright/test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

export async function verifyDemo(base, database) {
  const expect = playwrightExpect.configure({ timeout: 90000 });
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE || undefined });
  const page = await browser.newPage({ viewport: { width: 1440, height: 980 } });
  const button = name => page.getByRole('button', { name, exact: true });
  const link = name => page.getByRole('link', { name, exact: true });
  const proof = process.env.RELAY_PROOF_DIR;
  const capture = async name => {
    if (!proof) return;
    await mkdir(proof, { recursive: true });
    await page.screenshot({ caret: 'initial', path: join(proof, name + '.png') });
  };
  try {
    page.setDefaultTimeout(90000);
    await page.goto(base + '/login', { waitUntil: 'domcontentloaded' });
    await button('Open synthetic demo').click();
    const mira = page.getByRole('link', { name: /Mira Chen/ });
    await mira.waitFor();
    const search = page.getByLabel('Filter recent requests');
    await search.fill('Mira Chen');
    await mira.click();
    await page.waitForURL(u => u.searchParams.has('case'));
    await expect(search).toHaveValue('Mira Chen');
    await search.fill('');
    await page.getByRole('heading', { name: 'Duplicate charge', exact: true }).waitFor();
    await expect(page.locator('#draft')).toHaveValue(/two transaction dates/);
    await expect(page.getByText('Billing · Version 1')).toBeVisible();
    await expect(button('Review change')).toHaveCount(0);
    await expect(page.locator('.timeline')).toContainText('draft saved');
    await page.locator('#draft').evaluate(el => el.scrollIntoView({ block: 'end' }));
    await capture('01-source');
    await link('Open source').click();
    await page.waitForURL('**/knowledge#document-*');
    await expect(page.locator(':target')).toContainText('Check both charges');
    await page.goBack({ waitUntil: 'domcontentloaded' });
    await button('Approve saved draft').click();
    await expect(page.locator('.review-state')).toHaveText('approved');
    await button('Review change').click();
    await button('Approve exact change').waitFor();
    await expect(button('Create sandbox ticket')).toHaveCount(0);
    await button('Approve exact change').click();
    await button('Create sandbox ticket').waitFor();
    assert.deepEqual(await database.get('demo_tickets'), []);
    await button('Create sandbox ticket').click();
    await button('Retry same action').waitFor();
    const tickets = await database.get('demo_tickets');
    assert.equal(tickets.length, 1);
    assert.equal(tickets[0].status, 'pending');
    const receipt = page.locator('.ticket-status');
    await expect(receipt).toContainText(tickets[0].id.slice(0, 8));
    const submitted = page.waitForResponse(r => r.request().method() === 'POST' && r.url().includes('/workspace'));
    await button('Retry same action').click();
    assert.ok((await submitted).status() < 400);
    await expect(page.locator('#sandbox-result')).toContainText('Retry confirmed the same ticket.');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('.timeline')).toContainText('sandbox ticket created');
    await expect(page.locator('main').getByRole('alert')).toHaveCount(0);
    await expect(receipt).toContainText(tickets[0].id.slice(0, 8));
    assert.deepEqual(await database.get('demo_tickets'), tickets);
    await button('Retry same action').scrollIntoViewIfNeeded();
    await capture('02-ticket');
    await page.setViewportSize({ width: 375, height: 812 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.setViewportSize({ width: 1440, height: 980 });
    await link('View audit trail').click();
    await page.waitForURL('**/activity');
    for (const event of ['Draft approved', 'Action approved', 'Sandbox ticket created', 'Sandbox ticket updated']) {
      await expect(page.getByText(event, { exact: true })).toHaveCount(1);
    }
    await capture('03-activity');
    await page.locator('.activity-list li').filter({ hasText: 'Sandbox ticket created' })
      .getByRole('link', { name: 'Open case' }).click();
    await expect(receipt).toContainText(tickets[0].id.slice(0, 8));
    await expect(page.locator('#sandbox-result')).toContainText('Sandbox ticket confirmed');
    console.log('Verified source, draft approval, exact change approval, one ticket after retry and reload, audit and mobile width.');
  } catch (error) {
    console.error((await page.locator('body').innerText()).slice(-1800));
    throw error;
  } finally {
    await browser.close();
  }
}

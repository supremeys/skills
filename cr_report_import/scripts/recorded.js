import { test, expect } from '@playwright/test';

test('test', async ({ page }) => {
  await page.goto('https://myaccount.qualcomm.com/login?TYPE=33554433&REALMOID=06-0006f786-a2f4-1c10-ad60-90840a310000&GUID=&SMAUTHREASON=0&METHOD=GET&SMAGENTNAME=-SM-3povwZYzFq7kK5igjUBYgAdpxIaTZVkPnsewLqmuJzlQ75llbe6K2%2fAof8H6S9Ca&TARGET=-SM-HTTPS%3a%2f%2fopenid%2equalcomm%2ecom%2faffwebservices%2fredirectjsp%2fredirect_openid%2ejsp%3fresponse_type%3dcode%26client_id%3d000bec67--6570--185d--ab94--90820a312020%26state%3dcXdCUkd2YUwtZmtlazBYM05WMXV5cE9tWFlvRi0xdUFFc2pxWURxa1dVWERZ%26redirect_uri%3dhttps-%3A-%2F-%2Fqpm%2equalcomm%2ecom%26scope%3dopenid-%20profile%26code_challenge%3d5mwclamQHUDZIJrd9Vk6NnD6SRog9gpquxKtXakq4bg%26code_challenge_method%3dS256%26nonce%3dcXdCUkd2YUwtZmtlazBYM05WMXV5cE9tWFlvRi0xdUFFc2pxWURxa1dVWERZ%26SMPORTALURL%3dhttps-%3A-%2F-%2Fopenid%2equalcomm%2ecom-%2Faffwebservices-%2FCASSO-%2Foidc-%2FQPM--Prd-%2Fauthorize');
  await page.locator('[data-test-id="cta"]').click();
  await page.getByRole('combobox', { name: 'Select SP', exact: true }).click();
  await page.getByRole('searchbox').fill('MDM9206.TX.3.0.1');
  await page.getByText('MDM9206.TX.3.0.1').click();
  await page.getByText('MDM9206.TX.3.0.1-00184-STD.PROD-').click();
  await page.getByRole('tab', { name: 'Fixed CRs' }).click();
  await page.getByRole('button', { name: 'Download' }).click();
  await page.getByText('downloads page').click();
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('row', { name: 'r00184.1 MDM9206.TX.3.0.1-00184-STD.PROD-1 2026-06-30 02:56:26 Complete' }).locator('#downloadExcelFixedCR').click();
  const download = await downloadPromise;
});
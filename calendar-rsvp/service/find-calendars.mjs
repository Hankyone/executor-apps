// Prints the CALDAV_URL and calendar names to put in calendar-rsvp.env. Read-only.
// Needs ICLOUD_USER and ICLOUD_APP_PASSWORD in the environment.
const { ICLOUD_USER: user, ICLOUD_APP_PASSWORD: password } = process.env;
if (!user || !password) throw new Error("Set ICLOUD_USER and ICLOUD_APP_PASSWORD first.");
const authorization = "Basic " + Buffer.from(`${user}:${password}`).toString("base64");

async function propfind(url, prop, depth) {
  const response = await fetch(url, {
    method: "PROPFIND",
    headers: { authorization, depth: String(depth), "content-type": "application/xml" },
    body: `<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop>${prop}</d:prop></d:propfind>`,
  });
  if (!response.ok) throw new Error(`iCloud answered ${response.status}. Check the address and app-specific password.`);
  return { url: response.url, body: await response.text() };
}
const hrefIn = (body, tag) =>
  body.match(new RegExp(`<(?:\\w+:)?${tag}\\b[^>]*>\\s*<(?:\\w+:)?href[^>]*>([^<]+)<`, "i"))?.[1];

const root = await propfind("https://caldav.icloud.com/", "<d:current-user-principal/>", 0);
const principal = new URL(hrefIn(root.body, "current-user-principal"), root.url);
const account = await propfind(principal, "<c:calendar-home-set/>", 0);
const home = new URL(hrefIn(account.body, "calendar-home-set"), account.url);
home.port = "";
if (!home.pathname.endsWith("/")) home.pathname += "/";
console.log(`CALDAV_URL=${home}`);

const list = await propfind(home, "<d:displayname/><d:resourcetype/>", 1);
console.log("\nCalendars (use the first column as DEFAULT_CALENDAR):");
for (const [item] of list.body.matchAll(/<(?:\w+:)?response\b[\s\S]*?<\/(?:\w+:)?response>/gi)) {
  if (!/<(?:\w+:)?calendar\b/i.test(item)) continue;
  const href = item.match(/<(?:\w+:)?href[^>]*>([^<]+)</i)?.[1] ?? "";
  const name = item.match(/<(?:\w+:)?displayname[^>]*>([^<]*)</i)?.[1] ?? "";
  console.log(`  ${href.split("/").filter(Boolean).pop()}  ${name}`);
}

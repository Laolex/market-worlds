/**
 * Security probes for the membership and invite API.
 * Run against a server with development auth and a DISPOSABLE database:
 *   MW_DISPOSABLE_DATABASE_URL=postgres://... npx tsx scripts/membership-security-probes.ts http://127.0.0.1:3506
 */
import pg from "pg";
const APP = process.argv[2] ?? "http://127.0.0.1:3001";
const databaseUrl = process.env.MW_DISPOSABLE_DATABASE_URL;
const failures: string[] = [];
const check = (ok: boolean, m: string) => { console.log(`PROBE ${ok ? "ok  " : "FAIL"}: ${m}`); if (!ok) failures.push(m); };
const as = async (sub: string, method: string, path: string, body?: unknown) => {
  const r = await fetch(`${APP}${path}`, { method, headers: { "content-type": "application/json", "x-mw-dev-user": sub }, body: body !== undefined ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => null) as Record<string, unknown> | null };
};
const noAuth = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${APP}${path}`, { method, headers: { "content-type": "application/json" }, body: body !== undefined ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => null) as Record<string, unknown> | null };
};
async function main() {
  if (!databaseUrl) throw new Error("Set MW_DISPOSABLE_DATABASE_URL to a disposable database.");
  if (/55434/.test(databaseUrl)) throw new Error("Refusing to run against the shared development database port.");
  const db = new pg.Client({ connectionString: databaseUrl });
  await db.connect();
  try {
    const Q = async (sql: string) => db.query(sql);
    for (const [id, role] of [["experimenter","experimenter"],["agent","agent"],["viewer","viewer"],["ed","editor"],["alice","editor"]]) {
      await Q(`INSERT INTO users (id,subject,display_name) VALUES ('${id}','${id}','${id}') ON CONFLICT DO NOTHING`);
      await Q(`INSERT INTO world_members (world_id,user_id,role) VALUES ('solana-main','${id}','${role}') ON CONFLICT DO NOTHING`);
    }
    for (const actor of ["experimenter","agent","viewer"]) {
      check((await as(actor,"POST","/api/worlds/solana-main/members",{subject:"x",role:"viewer"})).status===403,`${actor} cannot add`);
      check((await as(actor,"PATCH","/api/worlds/solana-main/members/alice",{role:"viewer"})).status===403,`${actor} cannot change`);
      check((await as(actor,"DELETE","/api/worlds/solana-main/members/alice")).status===403,`${actor} cannot remove`);
    }
    for (const role of ["owner","agent"]) check((await as("ed","POST",`/api/worlds/solana-main/invites`,{role})).status===403,`editor cannot invite ${role}`);
    check((await as("ed","POST","/api/worlds/solana-main/invites",{role:"viewer"})).status===201,"editor can invite viewer");
    const ownerInvite = await as("dev-user","POST","/api/worlds/solana-main/invites",{role:"viewer"});
    const token = ownerInvite.body?.token as string;
    check((await noAuth("POST",`/api/invites/${token}/accept`)).status===401,"unauthenticated accept → 401");
    const join = await as("mallory","POST",`/api/invites/${token}/accept`);
    check(join.status===200 && join.body?.role==="viewer","mallory joins as viewer");
    check((await as("mallory","POST",`/api/invites/${token}/accept`)).status===410,"replay → 410");
    check((await as("nobody","POST",`/api/invites/${token}/accept`)).status===410,"third party replay → 410");
    const hijackInvite = await as("dev-user","POST","/api/worlds/solana-main/invites",{role:"owner"});
    const hToken = hijackInvite.body?.token as string;
    const attack = await as("attacker","POST",`/api/invites/${hToken}/accept`,{subject:"dev-user"});
    const rows = await Q("SELECT user_id FROM world_members WHERE world_id='solana-main' AND user_id='attacker'");
    check(attack.status===200 && rows.rowCount===1,"attacker joins as attacker, not dev-user");
    check((await as("dev-user","PATCH","/api/worlds/solana-main/members/dev-user",{role:"viewer"})).status===403,"cannot demote self");
    await Q("INSERT INTO users (id,subject,display_name) VALUES ('owner2','owner2','x') ON CONFLICT DO NOTHING");
    await Q("INSERT INTO world_members (world_id,user_id,role) VALUES ('solana-main','owner2','owner') ON CONFLICT DO NOTHING");
    check((await as("dev-user","PATCH","/api/worlds/solana-main/members/owner2",{role:"viewer"})).status===200,"can demote second owner");
    check((await noAuth("POST","/api/invites/SHORTBAD/accept")).status===404,"short token → 404");
    const evts = await Q("SELECT count(*) AS n FROM world_events");
    check(Number(evts.rows[0].n)>0,`${evts.rows[0].n} audit events recorded`);
  } finally { await db.end(); }
  failures.length ? (console.log(`PROBE RESULT: FAIL (${failures.length})`), process.exit(1)) : console.log("PROBE RESULT: PASS");
}
main().catch((e)=>{ console.error("PROBE ERROR",e instanceof Error?e.message:e); process.exit(1); });

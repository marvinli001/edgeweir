import { execFile, execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { MasterKey } from "../../src/server/lib/envelope";

// deploy.sh installs and upgrades the 宝塔 / aaPanel compose deployments
// (docs/deploy/baota.md). Servers only download the script, so it carries the
// compose templates itself; they must stay identical to the files in the repo.
const repo = resolve(import.meta.dirname, "../../../..");
const script = resolve(repo, "deploy.sh");
const read = (file: string) => readFileSync(resolve(repo, file), "utf8");

/** Runs bash with deploy.sh sourced (functions only) and returns stdout. */
function sourced(code: string, env: Record<string, string> = {}): string {
  return execFileSync("/bin/bash", ["-c", `source "$1"; ${code}`, "bash", script], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", EDGEWEIR_YES: "1", ...env },
  });
}

/** Like sourced, with errexit as when run, and the exit status and stderr too. */
function run(code: string, env: Record<string, string> = {}) {
  const result = spawnSync(
    "/bin/bash",
    ["-c", `source "$1"; set -Eeuo pipefail; ${code}`, "bash", script],
    {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", EDGEWEIR_YES: "1", ...env },
    },
  );
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const scratch = mkdtempSync(resolve(tmpdir(), "deploy-sh-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let dirs = 0;
/** A fresh directory with the given files. */
function directory(files: Record<string, string> = {}): string {
  const dir = resolve(scratch, `d${dirs++}`);
  mkdirSync(dir);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(resolve(dir, name, ".."), { recursive: true });
    writeFileSync(resolve(dir, name), content);
  }
  return dir;
}

/**
 * A docker stand-in for the install checks: the daemon answers, there is no
 * edgeweir-console container, and `docker volume inspect` succeeds when
 * VOLUME is set.
 */
const DOCKER = `docker() {
  case "$1 \${2:-}" in
    "volume inspect") [[ -n \${VOLUME:-} ]] ;;
    "inspect "*) return 1 ;;
    *) return 0 ;;
  esac
}`;

describe("deploy.sh", () => {
  it("blocks downgrade with live restricted credentials or an unavailable policy check", () => {
    const check = (value: string) =>
      run('deploy_mode(){ echo bundled; }; compose(){ echo "$RESULT"; }; check_key_downgrade', {
        RESULT: value,
      });
    expect(check("t").status).not.toBe(0);
    expect(check("").status).not.toBe(0);
    expect(check("f").status).toBe(0);
  });

  it("refuses extended address settings and failed checks before downgrade", () => {
    const check = (result: string) =>
      run('deploy_mode(){ echo bundled; }; compose(){ echo "$RESULT"; }; check_address_downgrade', {
        RESULT: result,
      });
    expect(check("t").status).not.toBe(0);
    expect(check("").status).not.toBe(0);
    expect(check("f").status).toBe(0);
    expect(run("downgrade_query(){ return 1; }; check_address_downgrade").status).not.toBe(0);
  });

  it("parses as bash", () => {
    execFileSync("bash", ["-n", script]);
  });

  it("asks to download the script first when piped into bash", () => {
    const bin = directory({ docker: "#!/bin/sh\nexit 0\n" });
    execFileSync("chmod", ["+x", resolve(bin, "docker")]);
    const result = spawnSync("/bin/bash", ["-s", "install"], {
      input: readFileSync(script),
      cwd: bin,
      encoding: "utf8",
      env: { PATH: `${bin}:${process.env.PATH ?? ""}` },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("请先下载脚本再运行");
  });

  it.each([
    ["host", "compose.baota-host.yml"],
    ["bundled", "compose.baota.yml"],
  ])("carries the %s template byte for byte (%s)", (mode, file) => {
    const printed = execFileSync("bash", [script, "template", mode], { encoding: "utf8" });
    expect(printed, `copy ${file} into deploy.sh`).toBe(read(file));
  });

  it("dumps host databases with the pinned PostgreSQL image of the bundled template", () => {
    const image = read("compose.baota.yml").match(
      /^\s*image:\s*\$\{EDGEWEIR_POSTGRES_IMAGE:-(postgres:\S+)\}$/m,
    )?.[1];
    expect(image).toMatch(/@sha256:[0-9a-f]{64}$/);
    const [tag] = (image ?? "").split("@");
    expect(read("deploy.sh")).toContain(`readonly PG_TAG=${tag}\n`);
    expect(read("deploy.sh")).toContain(`readonly PG_PINNED=$PG_TAG@${image?.split("@")[1]}\n`);
  });

  describe("PostgreSQL image (EDGEWEIR_POSTGRES_IMAGE)", () => {
    const pinned =
      read("deploy.sh").match(/^readonly PG_PINNED=\$PG_TAG@(sha256:\w+)$/m)?.[1] ?? "";
    const amd64Id = read("deploy.sh").match(/x86_64 \| amd64\) echo "(sha256:\w+)/)?.[1] ?? "";
    // A host whose images are all loaded by `docker load`: they have IDs, the
    // pinned digest is unknown (classic image store), LOCAL names the images.
    const docker = `docker() {
      case "$1 $2" in
        "info -f") echo "\${ARCH:-x86_64}" ;;
        "image inspect")
          if [[ $3 == -f ]]; then [[ " $LOCAL " == *" $5 "* ]] && echo "\${ID:-}"; return; fi
          [[ " $LOCAL " == *" $3 "* ]] ;;
      esac
    }`;
    const select = (env: Record<string, string>) =>
      run(`${docker}; DIR="\${EDGEWEIR_DIR:-}"; select_pg_image; echo "$PG_IMAGE"`, env);

    it("pulls the pinned image by default", () => {
      expect(select({ LOCAL: "" }).stdout).toBe(`postgres:18.6-alpine@${pinned}\n`);
    });

    it("uses the pinned image under EDGEWEIR_NO_PULL when it is local", () => {
      const result = select({
        EDGEWEIR_NO_PULL: "1",
        LOCAL: `postgres:18.6-alpine@${pinned}`,
        ID: "sha256:other",
      });
      expect(result.stdout).toBe(`postgres:18.6-alpine@${pinned}\n`);
    });

    it("falls back to the tag when its image ID is the one this architecture ships", () => {
      const result = select({ EDGEWEIR_NO_PULL: "1", LOCAL: "postgres:18.6-alpine", ID: amd64Id });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("postgres:18.6-alpine\n");
    });

    it("refuses a tag with another image ID, another architecture, or no image", () => {
      const other = select({
        EDGEWEIR_NO_PULL: "1",
        LOCAL: "postgres:18.6-alpine",
        ID: "sha256:0",
      });
      expect(other.status).toBe(1);
      expect(other.stderr).toContain("不是脚本固定的版本");
      const arch = select({
        EDGEWEIR_NO_PULL: "1",
        LOCAL: "postgres:18.6-alpine",
        ID: amd64Id,
        ARCH: "riscv64",
      });
      expect(arch.status).toBe(1);
      expect(arch.stderr).toContain("EDGEWEIR_POSTGRES_IMAGE");
      const none = select({ EDGEWEIR_NO_PULL: "1", LOCAL: "" });
      expect(none.status).toBe(1);
      expect(none.stderr).toContain("本机没有 postgres:18.6-alpine");
    });

    it("uses EDGEWEIR_POSTGRES_IMAGE, which must be local under EDGEWEIR_NO_PULL", () => {
      const ok = select({
        EDGEWEIR_NO_PULL: "1",
        EDGEWEIR_POSTGRES_IMAGE: "registry.example/pg:18",
        LOCAL: "registry.example/pg:18",
      });
      expect(ok.stdout).toBe("registry.example/pg:18\n");
      const missing = select({
        EDGEWEIR_NO_PULL: "1",
        EDGEWEIR_POSTGRES_IMAGE: "registry.example/pg:18",
        LOCAL: "",
      });
      expect(missing.status).toBe(1);
      expect(missing.stderr).toContain("本机没有 registry.example/pg:18");
    });

    it("reads the image from .env and keeps a non-default one there", () => {
      const dir = directory({
        ".env": "EDGEWEIR_POSTGRES_IMAGE=registry.example/pg:18\n",
        "compose.yml": "image: ${EDGEWEIR_POSTGRES_IMAGE:-x}\n",
      });
      expect(select({ EDGEWEIR_DIR: dir, LOCAL: "" }).stdout).toBe("registry.example/pg:18\n");
      const fresh = directory({
        ".env": "A=1\n",
        "compose.yml": "image: ${EDGEWEIR_POSTGRES_IMAGE:-x}\n",
      });
      const result = run(
        `${docker}; DIR="$EDGEWEIR_DIR"; COMPOSE_FILE=compose.yml; persist_pg_image; env_get EDGEWEIR_POSTGRES_IMAGE`,
        { EDGEWEIR_DIR: fresh, EDGEWEIR_NO_PULL: "1", LOCAL: "postgres:18.6-alpine", ID: amd64Id },
      );
      expect(result.stdout).toBe("postgres:18.6-alpine");
      expect(readFileSync(resolve(fresh, ".env"), "utf8")).toContain(
        "EDGEWEIR_POSTGRES_IMAGE=postgres:18.6-alpine",
      );
    });
  });

  it.each(["compose.yml", "compose.baota.yml", "compose.baota-host.yml"])(
    "%s passes the previous master key for a rotation",
    (file) => {
      expect(read(file)).toMatch(
        /^ {2,6}EDGEWEIR_MASTER_KEY_PREVIOUS: \$\{EDGEWEIR_MASTER_KEY_PREVIOUS:-\}$/m,
      );
    },
  );

  it("keeps the web console on loopback and the node channel public with host networking", () => {
    const host = read("compose.baota-host.yml");
    expect(host).toMatch(/^\s*network_mode: host$/m);
    expect(host).toMatch(/^\s*HOST: 127\.0\.0\.1$/m);
    // From .env, which panels read (they skip compose.override.yml); ":-" keeps
    // 0.0.0.0 when it is unset or empty (an empty NODE_API_HOST would follow HOST).
    expect(host).toMatch(/^\s*NODE_API_HOST: \$\{EDGEWEIR_NODE_API_HOST:-0\.0\.0\.0\}$/m);
    expect(host).not.toMatch(/^\s*ports:/m);
  });

  it("generates master keys envelope.ts accepts, with and without openssl", () => {
    // Without openssl the script falls back to /dev/urandom and base64.
    const bare = mkdtempSync(resolve(tmpdir(), "deploy-sh-"));
    for (const tool of ["base64", "basename", "dirname", "head", "od", "tr"]) {
      const found = execFileSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim();
      symlinkSync(found, resolve(bare, tool));
    }
    for (const path of [process.env.PATH ?? "", bare]) {
      for (let i = 0; i < 20; i++) {
        const key = sourced("rand_base64 32", { PATH: path }).trim();
        expect(() => new MasterKey(key), `${path}: ${key}`).not.toThrow();
      }
      expect(sourced("rand_hex 24", { PATH: path }).trim()).toMatch(/^[0-9a-f]{48}$/);
    }
  });

  it.each([
    ["127.0.0.1", "5432", "edgeweir", "edgeweir", "p@ss:w/rd$%&?#中 ", ""],
    ["db.example.com", "6543", "edge-weir", "app_user", "s3cret", "verify-full"],
    ["2001:db8::5", "5432", "edgeweir", "edgeweir", "x", "no-verify"],
  ])("builds and parses DATABASE_URL for %s", (host, port, name, user, password, sslmode) => {
    const url = sourced(
      "DB_HOST=$H DB_PORT=$P DB_NAME=$D DB_USER=$U DB_PASS=$W DB_SSLMODE=$S; db_url",
      { H: host, P: port, D: name, U: user, W: password, S: sslmode },
    );
    // The URL goes into .env unquoted: nothing Compose would expand or cut.
    expect(url).not.toMatch(/[\s"'`\\$#]/);
    expect(sourced('env_safe "$URL" && echo safe', { URL: url }).trim()).toBe("safe");
    const parsed = new URL(url);
    expect(decodeURIComponent(parsed.password)).toBe(password);
    const fields = sourced(
      'db_parse "$URL"; printf "%s\\n" "$DB_HOST" "$DB_PORT" "$DB_NAME" "$DB_USER" "$DB_PASS" "$DB_SSLMODE"',
      { URL: url },
    );
    expect(fields.split("\n").slice(0, 6)).toEqual([host, port, name, user, password, sslmode]);
  });

  it("rejects connection strings it cannot hand to a PostgreSQL client", () => {
    for (const url of [
      "mysql://u:p@h/db",
      "postgres://h/db",
      "postgres://u:p@h1:5432,h2:5432/db",
      "postgres://u:p@h:5432",
    ]) {
      expect(() => sourced('db_parse "$URL"', { URL: url }), url).toThrow();
    }
  });

  it("validates the entire database check response before using Bash arithmetic", () => {
    const dir = directory();
    const code = `select_pg_image() { :; }; pg_client() { printf '%s\\n' "$DB_REPLY"; }; DB_HOST=db DB_PORT=5432 DB_NAME=edgeweir DB_USER=operator; db_check; printf 'used=%s\\n' "$DB_USED"`;
    for (const reply of [
      'a[$(touch "$MARKER")] t t f',
      "18 t t f extra",
      "18 t t f\n18 t t f",
      "18 true t f",
      "18 t t x",
      "1234 t t f",
    ]) {
      const result = run(code, { DB_REPLY: reply, MARKER: resolve(dir, "injected") });
      expect(result.status, reply).toBe(1);
      expect(result.stderr).toContain("数据库返回了无效的版本或权限信息");
    }
    expect(existsSync(resolve(dir, "injected"))).toBe(false);
    for (const reply of ["18 t t f", "018 t t t"]) {
      const result = run(code, { DB_REPLY: reply });
      expect(result.status, reply).toBe(0);
      expect(result.stdout).toContain(`used=${reply.endsWith("t") ? "t" : "f"}`);
    }
  });

  it.each([
    ["https://cdn-admin.example.com", true],
    ["http://[2001:db8::1]:3000", true],
    ["https://cdn-admin.example.com:65535", true],
    ["https://cdn-admin.example.com:65536", false],
    ["https://cdn-admin.example.com/console", false],
    ["cdn-admin.example.com:8080", false],
  ])("valid_url %s: %s", (url, valid) => {
    expect(run('valid_url "$URL"', { URL: url }).status === 0).toBe(valid);
  });

  describe("install refuses to start over earlier data (P1-52)", () => {
    const unattended = {
      EDGEWEIR_PUBLIC_URL: "https://cdn-admin.example.com",
      EDGEWEIR_NO_PULL: "1",
    };

    it("stops on the bundled database volume an earlier install left", () => {
      const dir = resolve(scratch, "fresh-bundled");
      const result = run(`${DOCKER}; cmd_install`, {
        ...unattended,
        EDGEWEIR_DB: "bundled",
        EDGEWEIR_DIR: dir,
        VOLUME: "1",
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Docker 卷 edgeweir_postgres-data 已存在");
      expect(result.stderr).toContain("docker volume rm edgeweir_postgres-data");
      expect(existsSync(dir)).toBe(false);
    });

    it("stops on a host database a console has already migrated", () => {
      const dir = resolve(scratch, "fresh-host");
      // server version, CREATE on the database and on public, migrations table
      const psql = (used: string) => `pg_client() { echo "18 t t ${used}"; }`;
      const env = {
        ...unattended,
        EDGEWEIR_DB: "host",
        EDGEWEIR_DIR: dir,
        DATABASE_URL: "postgres://edgeweir:secret@127.0.0.1:5432/edgeweir",
      };
      const used = run(`${DOCKER}; ${psql("t")}; cmd_install`, env);
      expect(used.status).toBe(1);
      expect(used.stderr).toContain("数据库 edgeweir 里已经有 Edgeweir 的数据");
      expect(existsSync(dir)).toBe(false);
      // An empty database gets past the check (to the image, missing here). The ports are the
      // target host's: the test host's own listeners (a dev server on 3000) are not in the way.
      const empty = run(
        `${DOCKER}; ${psql("f")}; port_in_use() { return 1; }; resolve_version() { exit 7; }; cmd_install`,
        env,
      );
      expect(empty.status, empty.stderr).toBe(7);
    });

    it("stops on a node channel port below 1024 in host mode, which the console cannot bind", () => {
      const env = {
        ...unattended,
        EDGEWEIR_DIR: resolve(scratch, "low-port"),
        EDGEWEIR_NODE_API_URL: "https://cdn-admin.example.com",
        DATABASE_URL: "postgres://edgeweir:secret@127.0.0.1:5432/edgeweir",
      };
      const stubs = `${DOCKER}; pg_client() { echo "18 t t f"; }; port_in_use() { return 1; }; resolve_version() { exit 7; }`;
      const host = run(`${stubs}; cmd_install`, { ...env, EDGEWEIR_DB: "host" });
      expect(host.status).toBe(1);
      expect(host.stderr).toContain("host 模式下节点通道端口不能小于 1024");
      // Docker publishes the port in bundled mode.
      const bundled = run(`${stubs}; cmd_install`, { ...env, EDGEWEIR_DB: "bundled" });
      expect(bundled.status, bundled.stderr).toBe(7);
    });

    it("never writes into a directory that holds other files", () => {
      const dir = directory({ "compose.yml": "services: {}\n", "deploy.sh": "" });
      const result = run(`${DOCKER}; cmd_install`, {
        ...unattended,
        EDGEWEIR_DB: "bundled",
        EDGEWEIR_DIR: dir,
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("不是空目录（有 compose.yml）");
      expect(readFileSync(resolve(dir, "compose.yml"), "utf8")).toBe("services: {}\n");
      // The script itself, downloaded into the directory, is not in the way.
      expect(sourced('other_entries "$D"', { D: directory({ "deploy.sh": "" }) })).toBe("");
      expect(sourced('other_entries "$D"', { D: directory({ ".env.old": "" }) })).toBe(
        ".env.old\n",
      );
    });
  });

  describe("backups (P1-54)", () => {
    const bin = directory({
      date: '#!/bin/sh\nprintf "%s\\n" "$STAMP"\n',
      docker: `#!/bin/sh
case " $* " in
  *" pg_dump "*)
    printf '%s' "$DUMP"
    if [ "$DUMP" = partial ]; then
      ls -1 "$EDGEWEIR_DIR/backups" > "$EDGEWEIR_DIR/visible-during-dump"
      exit 1
    fi
    if [ "$DUMP" = missing-compose ]; then rm "$EDGEWEIR_DIR/compose.yml"; fi ;;
esac
`,
    });
    execFileSync("chmod", ["+x", resolve(bin, "docker"), resolve(bin, "date")]);
    const deployment = (files: Record<string, string> = {}) =>
      directory({
        ".env": "POSTGRES_PASSWORD=x\n",
        "compose.yml": read("compose.baota.yml"),
        ...files,
      });
    const backup = (dir: string, stamp: string, dump: string, keep = 2) =>
      promisify(execFile)("/bin/bash", [script, "backup"], {
        env: {
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          EDGEWEIR_YES: "1",
          EDGEWEIR_DIR: dir,
          EDGEWEIR_BACKUP_KEEP: String(keep),
          STAMP: stamp,
          DUMP: dump,
        },
      });

    it("leave the master keys and the session secret out of the .env copy", () => {
      const dir = directory({
        ".env": [
          "# comment",
          "EDGEWEIR_MASTER_KEY=bWFzdGVyLWtleS1tYXN0ZXIta2V5LW1hc3Rlci1rZXkhIQ==",
          "EDGEWEIR_MASTER_KEY_PREVIOUS=b2xkLW1hc3Rlci1rZXktb2xkLW1hc3Rlci1rZXktb2xkIQ==",
          "BETTER_AUTH_SECRET=session-secret-session-secret-session",
          "POSTGRES_PASSWORD=0123abcd",
          "EDGEWEIR_PUBLIC_URL=https://cdn-admin.example.com",
          "",
        ].join("\n"),
      });
      const copy = sourced("DIR=$D; env_for_backup", { D: dir });
      expect(copy).not.toContain("bWFzdGVy");
      expect(copy).not.toContain("b2xkLW1h");
      expect(copy).not.toContain("session-secret");
      expect(copy).toMatch(/^# EDGEWEIR_MASTER_KEY= /m);
      expect(copy).toMatch(/^# EDGEWEIR_MASTER_KEY_PREVIOUS= /m);
      expect(copy).toMatch(/^# BETTER_AUTH_SECRET= /m);
      expect(copy).toContain("POSTGRES_PASSWORD=0123abcd\n");
      expect(copy).toContain("EDGEWEIR_PUBLIC_URL=https://cdn-admin.example.com\n");
    });

    it("keep the newest EDGEWEIR_BACKUP_KEEP and nothing they did not create", () => {
      const names = [
        "20260901-090000",
        "20260915-120000-before-20260915-a1b2c3d",
        "20260929-153000",
        "20261001-080000-before-20261001-b2c3d4e",
      ];
      const dir = directory({
        ...Object.fromEntries(
          names.flatMap((n) =>
            ["edgeweir.dump", "env", "docker-compose.yaml"].map((f) => [`backups/${n}/${f}`, "x"]),
          ),
        ),
        "backups/manual/edgeweir.dump": "x",
      });
      sourced("DIR=$D; prune_backups 2", { D: dir });
      expect(readdirSync(resolve(dir, "backups")).sort()).toEqual([...names.slice(2), "manual"]);
      sourced("DIR=$D; prune_backups 0", { D: dir });
      expect(readdirSync(resolve(dir, "backups"))).toHaveLength(3);
      expect(sourced("backup_keep")).toBe("5");
      expect(sourced("backup_keep", { EDGEWEIR_BACKUP_KEEP: "08" })).toBe("8");
      expect(run("backup_keep", { EDGEWEIR_BACKUP_KEEP: "all" }).status).toBe(1);
    });

    it("keeps two valid backups across a failed dump and a legacy partial dump", async () => {
      const first = "20261001-080000";
      const legacy = "20261001-083000-before-restore";
      const last = "20261001-100000";
      const dir = deployment({ [`backups/${legacy}/edgeweir.dump`]: "truncated" });
      const root = resolve(dir, "backups");
      await backup(dir, first, "first");
      const beforeFailure = readdirSync(root).sort();
      await expect(backup(dir, "20261001-090000", "partial")).rejects.toThrow(/pg_dump/);
      const visible = readFileSync(resolve(dir, "visible-during-dump"), "utf8").trim().split("\n");
      expect(visible.filter((name) => /^\d/.test(name)).sort()).toEqual([first, legacy]);
      expect(readdirSync(root).sort()).toEqual(beforeFailure);
      await backup(dir, last, "last");
      const published = readdirSync(root).filter((name) => /^\d/.test(name));
      expect(published.sort()).toEqual([first, legacy, last]);
      expect(readFileSync(resolve(root, first, "edgeweir.dump"), "utf8")).toBe("first");
      expect(readFileSync(resolve(root, last, "edgeweir.dump"), "utf8")).toBe("last");

      // A successful dump alone is insufficient if the configuration copy fails.
      await expect(backup(dir, "20261001-110000", "missing-compose", 1)).rejects.toThrow();
      expect(readdirSync(root).sort()).toEqual([first, legacy, last]);
    });

    it("publishes concurrent backups with the same timestamp to separate directories", async () => {
      const dir = deployment();
      const root = resolve(dir, "backups");
      const stamp = "20261001-080000";
      await Promise.all([backup(dir, stamp, "one"), backup(dir, stamp, "two")]);
      const names = readdirSync(root).filter((name) => name.startsWith(stamp));
      expect(names).toContain(stamp);
      const dumps = names.map((name) => {
        const path = resolve(root, name);
        expect(statSync(path).mode & 0o777).toBe(0o700);
        for (const file of ["edgeweir.dump", "env", "compose.yml"]) {
          expect(statSync(resolve(path, file)).mode & 0o777).toBe(0o600);
        }
        return readFileSync(resolve(path, "edgeweir.dump"), "utf8");
      });
      expect(dumps.sort()).toEqual(["one", "two"]);

      // The first path becomes available again when retention drops to one.
      await backup(dir, stamp, "three", 1);
      await backup(dir, stamp, "four", 1);
      const kept = readdirSync(root).filter((name) => name.startsWith(stamp));
      expect(kept).toHaveLength(1);
      expect(readFileSync(resolve(root, kept[0] ?? "", "edgeweir.dump"), "utf8")).toBe("four");
    });
  });

  describe("restore (U-14)", () => {
    const LIST = [
      ";     Format: CUSTOM",
      "3401; 0 16390 TABLE DATA public site edgeweir",
      "3402; 0 16385 TABLE DATA drizzle __drizzle_migrations edgeweir",
    ].join("\n");
    const ENV = [
      "EDGEWEIR_MASTER_KEY=bWFzdGVyLWtleS1tYXN0ZXIta2V5LW1hc3Rlci1rZXkhIQ==",
      "POSTGRES_PASSWORD=0123abcd",
      "DATABASE_URL=postgres://app:secret@127.0.0.1:5432/edgeweir",
      "EDGEWEIR_PUBLIC_URL=https://cdn-admin.example.com",
      "",
    ].join("\n");
    /**
     * Stand-ins for Compose, the host-mode PostgreSQL client and docker: each call
     * goes to $D/log with the SQL it was fed, dumps and lists come from the
     * environment, and an import fails with FAIL_RESTORE.
     */
    const STUBS = `
      client() {
        case "$*" in
          "run --rm"*) printf '%s\\r\\n' "$FILE_URL" ;;
          *"pg_restore --list"*) cat >/dev/null; printf '%s\\n' "$LIST" ;;
          *pg_has_role*) printf '%s\\n' "\${PRIVILEGES:-t t}" ;;
          *pg_dump*) printf current ;;
          *psql*) cat >>"$D/log" ;;
          *pg_restore*) printf 'stdin %s\\n' "$(cat)" >>"$D/log"; [[ -z \${FAIL_RESTORE:-} ]] ;;
        esac
      }
      compose() { printf 'compose %s\\n' "$*" >>"$D/log"; client "$@"; }
      pg_client() { printf 'pg_client %s\\n' "$*" >>"$D/log"; client "$@"; }
      docker() { printf '{"status":"ok","version":"20261001-abc1234"}'; }
      # Never ask on the terminal that runs the tests.
      INTERACTIVE=
      DIR=$D; COMPOSE_FILE=compose.yml`;
    const deployment = (mode: "host" | "bundled", backups = ["20261001-080000"], env = ENV) =>
      directory({
        ".env": env,
        "compose.yml": read(mode === "host" ? "compose.baota-host.yml" : "compose.baota.yml"),
        ...Object.fromEntries(backups.map((b) => [`backups/${b}/edgeweir.dump`, `dump of ${b}`])),
      });
    const restore = (dir: string, args: string, env: Record<string, string> = {}) =>
      run(`${STUBS}; cmd_restore ${args}`, { D: dir, LIST, ...env });
    const log = (dir: string) => readFileSync(resolve(dir, "log"), "utf8");
    /** The log lines that start with one of the prefixes, in order. */
    const calls = (dir: string, ...prefixes: string[]) =>
      log(dir)
        .split("\n")
        .filter((line) => prefixes.some((p) => line.startsWith(p)));

    it("backs up, stops the console, recreates the bundled database and imports the dump", () => {
      const backups = [
        "20260927-080000",
        "20260928-080000",
        "20260929-080000",
        "20260930-080000",
        "20261001-080000",
      ];
      const dir = deployment("bundled", backups);
      const result = restore(dir, "20260927-080000");
      expect(result.status, result.stderr).toBe(0);
      expect(calls(dir, "compose ")).toEqual([
        "compose up -d --wait postgres",
        "compose exec -T postgres pg_restore --list",
        "compose exec -T postgres pg_dump -U edgeweir -d edgeweir --format=custom",
        "compose stop console",
        "compose exec -T postgres psql -X -q -v ON_ERROR_STOP=1 -v db=edgeweir -U edgeweir -d postgres",
        "compose exec -T postgres pg_restore --exit-on-error --single-transaction --no-owner --no-privileges -U edgeweir --dbname=edgeweir",
        "compose up -d postgres",
        "compose ps -q postgres",
        "compose up -d --wait --remove-orphans",
      ]);
      expect(log(dir)).toContain(
        'DROP DATABASE IF EXISTS :"db" WITH (FORCE);\nCREATE DATABASE :"db";\n',
      );
      expect(log(dir)).toContain("stdin dump of 20260927-080000\n");
      // .env is left alone; the current data is kept, and no backup is pruned.
      expect(readFileSync(resolve(dir, ".env"), "utf8")).toBe(ENV);
      const kept = readdirSync(resolve(dir, "backups")).sort();
      expect(kept.slice(0, 5)).toEqual(backups);
      expect(kept[5]).toMatch(/^\d{8}-\d{6}-before-restore$/);
      expect(readFileSync(resolve(dir, "backups", kept[5] ?? "", "edgeweir.dump"), "utf8")).toBe(
        "current",
      );
      expect(result.stderr).toContain("已恢复，版本 20261001-abc1234");
    });

    it("drops and recreates a host database through the PostgreSQL client image", () => {
      const dir = deployment("host");
      const result = restore(dir, `${dir}/backups/20261001-080000/edgeweir.dump --no-backup`);
      expect(result.status, result.stderr).toBe(0);
      expect(calls(dir, "pg_client ", "compose ")).toEqual([
        "pg_client --stdin pg_restore --list",
        // May this user drop and create the database?
        expect.stringMatching(/^pg_client psql -XAtq .* -c select pg_has_role\(.*rolcreatedb/),
        "compose stop console",
        "pg_client --stdin psql -X -q -v ON_ERROR_STOP=1 -v db=edgeweir -d postgres",
        "pg_client --stdin pg_restore --exit-on-error --single-transaction --no-owner --no-privileges --dbname=edgeweir",
        "compose up -d --wait --remove-orphans",
      ]);
      expect(log(dir)).toContain("stdin dump of 20261001-080000\n");
      expect(readdirSync(resolve(dir, "backups"))).toEqual(["20261001-080000"]);
    });

    it("reads a host DATABASE_URL_FILE through a one-off console container", () => {
      const env = ENV.replace(/^DATABASE_URL=.*\n/m, "");
      const dir = deployment("host", ["20261001-080000"], env);
      const result = restore(dir, "20261001-080000", {
        FILE_URL: "postgres://owner:s%40fe@127.0.0.1:5432/fromfile",
      });
      expect(result.status, result.stderr).toBe(0);
      const run = calls(dir, "compose run");
      // Once for the check, once for the backup before the restore.
      expect(run).toHaveLength(2);
      expect(run[0]).toMatch(
        /^compose run --rm --no-deps -T --entrypoint sh console -c .*\$DATABASE_URL_FILE/,
      );
      expect(calls(dir, "pg_client --stdin psql")).toEqual([
        "pg_client --stdin psql -X -q -v ON_ERROR_STOP=1 -v db=fromfile -d postgres",
      ]);
      // Without a URL from either source nothing is touched.
      const none = deployment("host", ["20261001-080000"], env);
      const refused = restore(none, "20261001-080000", { FILE_URL: "" });
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain("DATABASE_URL（.env 或 DATABASE_URL_FILE）无法解析");
      expect(log(none)).not.toMatch(/pg_dump|stop console|psql/);
    });

    it.each([
      ["no backup is named", "", {}, "用法：./deploy.sh restore"],
      ["the backup is missing", "20260101-000000", {}, "找不到备份 20260101-000000"],
      [
        "the dump is not an Edgeweir database",
        "20261001-080000",
        { LIST: "3401; 0 1 TABLE DATA public t x" },
        "不是 Edgeweir 控制台数据库的备份",
      ],
      ["nobody confirmed it", "20261001-080000", { EDGEWEIR_YES: "" }, "设置 EDGEWEIR_YES=1"],
    ])("stops before touching anything when %s", (_, args, env, message) => {
      const dir = deployment("bundled");
      writeFileSync(resolve(dir, "log"), "");
      const result = restore(dir, args, env);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(message);
      expect(log(dir)).not.toMatch(/pg_dump|stop console|psql|--dbname/);
    });

    it("refuses a host database the user cannot drop and create", () => {
      const dir = deployment("host");
      const result = restore(dir, "20261001-080000", { PRIVILEGES: "t f" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("CREATEDB");
      expect(log(dir)).not.toMatch(/pg_dump|stop console|-d postgres/);
    });

    it("leaves the console stopped and names the earlier data when the import fails", () => {
      const dir = deployment("bundled");
      const result = restore(dir, "20261001-080000", { FAIL_RESTORE: "1" });
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(
        /\.\/deploy\.sh restore \S+\/backups\/\d{8}-\d{6}-before-restore --no-backup/,
      );
      expect(log(dir)).not.toContain("up -d --wait --remove-orphans");
    });
  });

  describe("restart applies .env (S-13)", () => {
    /** Stand-ins: each compose call goes to $D/log; the console reports its version. */
    const STUBS = `
      compose() { printf 'compose %s\\n' "$*" >>"$D/log"; }
      docker() { printf '{"status":"ok","version":"20261001-abc1234"}'; }
      preflight() { :; }
      find_dir() { DIR=$D; COMPOSE_FILE=compose.yml; }`;
    const restart = (mode: "host" | "bundled") => {
      const dir = directory({
        ".env": "EDGEWEIR_PUBLIC_URL=https://cdn-admin.example.com\n",
        "compose.yml": read(mode === "host" ? "compose.baota-host.yml" : "compose.baota.yml"),
      });
      const result = run(`${STUBS}; main restart`, { D: dir });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain("已重启，版本 20261001-abc1234");
      return readFileSync(resolve(dir, "log"), "utf8").trim().split("\n");
    };

    it("recreates the console instead of restarting the old container", () => {
      expect(restart("host")).toEqual([
        "compose up -d --wait --remove-orphans --force-recreate console",
      ]);
      // Bundled: the database first, and the panel nginx's gateway kept in .env.
      expect(restart("bundled")).toEqual([
        "compose up -d postgres",
        "compose ps -q postgres",
        "compose up -d --wait --remove-orphans --force-recreate console",
      ]);
    });

    it("starts without forcing anything", () => {
      const dir = directory({
        ".env": "EDGEWEIR_PUBLIC_URL=https://cdn-admin.example.com\n",
        "compose.yml": read("compose.baota-host.yml"),
      });
      expect(run(`${STUBS}; main start`, { D: dir }).status).toBe(0);
      expect(readFileSync(resolve(dir, "log"), "utf8")).toBe(
        "compose up -d --wait --remove-orphans\n",
      );
    });
  });

  describe("host mode node channel listen address", () => {
    const template = read("compose.baota-host.yml");
    /**
     * check_node_listen in a host deployment with this .env (and extra files);
     * the host listens on ADDRS (space separated) on EDGEWEIR_NODE_API_PORT.
     */
    const check = (env: string, addrs: string, files: Record<string, string> = {}) =>
      run(
        `listen_addresses() { if [[ $1 == "$WANT_PORT" ]]; then tr ' ' '\\n' <<<"$ADDRS"; fi; }
         DIR=$D; COMPOSE_FILE=compose.yml; check_node_listen`,
        {
          D: directory({ ".env": env, "compose.yml": template, ...files }),
          ADDRS: addrs,
          WANT_PORT: /^EDGEWEIR_NODE_API_PORT=(.*)$/m.exec(env)?.[1] ?? "8443",
        },
      );
    const override = (environment: string) => ({
      "compose.override.yml": `services:\n  console:\n    environment:\n${environment}`,
    });

    it("warns when the node channel should be public and listens on loopback only", () => {
      const result = check("EDGEWEIR_NODE_API_PORT=9443\n", "127.0.0.1:9443 [::1]:9443");
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain("镜像版本不支持 NODE_API_HOST");
      expect(check("EDGEWEIR_NODE_API_PORT=9443\n", "0.0.0.0:9443").stderr).toBe("");
      expect(check("EDGEWEIR_NODE_API_HOST=\n", "*:8443").stderr).toBe("");
    });

    it.each(["127.0.0.1", "::1", "localhost"])(
      "takes loopback from EDGEWEIR_NODE_API_HOST=%s as asked for (nginx stream)",
      (host) => {
        const result = check(
          `EDGEWEIR_NODE_API_HOST=${host}\nEDGEWEIR_NODE_API_PORT=18443\n`,
          "127.0.0.1:18443",
        );
        expect(result.status, result.stderr).toBe(0);
        expect(result.stderr).toBe("");
      },
    );

    it("asks to move NODE_API_HOST out of the override file, which panels skip", () => {
      const result = check(
        "EDGEWEIR_NODE_API_PORT=18443\n",
        "127.0.0.1:18443",
        override("      NODE_API_HOST: 127.0.0.1\n"),
      );
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain("compose.override.yml 设置了 NODE_API_HOST");
      expect(result.stderr).toContain("改在 .env 中设置 EDGEWEIR_NODE_API_HOST");
      // The loopback listener is the override's, not an image without NODE_API_HOST.
      expect(result.stderr).not.toContain("镜像版本不支持");
      expect(
        check("", "0.0.0.0:8443", override("      - NODE_API_HOST=127.0.0.1\n")).stderr,
      ).toContain("设置了 NODE_API_HOST");
      // Comments and other names do not count.
      expect(
        check(
          "",
          "0.0.0.0:8443",
          override(
            "      # NODE_API_HOST: 127.0.0.1\n      EDGEWEIR_NODE_API_HOSTNAMES: a.example\n",
          ),
        ).stderr,
      ).toBe("");
    });

    it("names a compose file that predates EDGEWEIR_NODE_API_HOST", () => {
      const older = template.replace("${EDGEWEIR_NODE_API_HOST:-0.0.0.0}", "0.0.0.0");
      expect(older).not.toBe(template);
      const result = check(
        "EDGEWEIR_NODE_API_HOST=127.0.0.1\nEDGEWEIR_NODE_API_PORT=18443\n",
        "0.0.0.0:18443",
        { "compose.yml": older },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain("compose.yml 是较早的模板");
      // Without the variable the older file listens where .env says.
      expect(check("", "0.0.0.0:8443", { "compose.yml": older }).stderr).toBe("");
    });
  });

  describe("update versions (P1-56)", () => {
    // Two images of the same day; the smaller commit hash is the newer one.
    const labels = `docker() {
      case "$*" in
        *20260930-f00baa1*) echo 2026-09-30T10:00:00+08:00 ;;
        *20260930-0123456*) echo 2026-09-30T12:00:00+02:00 ;;
      esac
    }`;

    it.each([
      ["20260929-fffffff", "20260930-0000000", "newer"],
      ["20260930-0000000", "20260929-fffffff", "older"],
      ["20260930-f00baa1", "20260930-0123456", "newer"],
      ["20260930-0123456", "20260930-f00baa1", "older"],
      ["20260930-f00baa1", "20260930-abcdef0", "unknown"],
      ["20260930-abcdef0", "20260930-abcdef0@sha256:00", "same"],
      ["latest", "20260930-0123456", "unknown"],
      ["20260929-a1b2c3d@sha256:00", "20260930-0123456", "newer"],
    ])("orders %s → %s as %s", (from, to, order) => {
      expect(sourced(`${labels}; version_order "$FROM" "$TO"`, { FROM: from, TO: to })).toBe(
        `${order}\n`,
      );
    });

    describe("channels", () => {
      // A registry with stable at 20261011-1111111, latest at 20261012-2222222.
      const registry = `docker() {
        case "$1 $2" in
          "pull -q") echo "pull $3" >> "$LOG" ;;
          "tag "*) echo "tag $2 $3" >> "$LOG" ;;
          "image inspect")
            if [[ $3 != -f ]]; then [[ $3 != *:missing ]]; return; fi
            case "$4 $5" in
              *version*:stable) echo 20261011-1111111 ;;
              *version*:latest) echo 20261012-2222222 ;;
            esac ;;
        esac
      }`;

      it.each([
        ["stable", "20261011-1111111"],
        ["latest", "20261012-2222222"],
        ["20261001-0000000", "20261001-0000000"],
      ])("resolves %s to the dated tag %s and pulls it", (want, pinned) => {
        const log = resolve(directory(), "log");
        writeFileSync(log, "");
        expect(sourced(`${registry}; resolve_version "$W"`, { W: want, LOG: log })).toBe(pinned);
        const pulls = readFileSync(log, "utf8");
        expect(pulls).toContain(`pull ghcr.io/marvinli001/edgeweir:${want}\n`);
        if (want !== pinned)
          expect(pulls).toContain(`pull ghcr.io/marvinli001/edgeweir:${pinned}\n`);
      });

      it("tags a loaded channel image with its dated tag under EDGEWEIR_NO_PULL", () => {
        const log = resolve(directory(), "log");
        writeFileSync(log, "");
        const docker = registry.replace("[[ $3 != *:missing ]]", "[[ $3 != *:20261011-1111111 ]]");
        expect(
          sourced(`${docker}; resolve_version stable`, { LOG: log, EDGEWEIR_NO_PULL: "1" }),
        ).toBe("20261011-1111111");
        expect(readFileSync(log, "utf8")).toBe(
          "tag ghcr.io/marvinli001/edgeweir:stable ghcr.io/marvinli001/edgeweir:20261011-1111111\n",
        );
      });

      it("installs and updates from stable by default", () => {
        expect(read("deploy.sh")).toContain('resolve_version "${EDGEWEIR_VERSION:-stable}"');
        expect(read("deploy.sh")).toMatch(/cmd_update\(\) \{\n {2}local target=stable /);
        for (const file of ["compose.yml", "compose.baota.yml", "compose.baota-host.yml"]) {
          expect(read(file), file).toContain(
            "image: ghcr.io/marvinli001/edgeweir:${EDGEWEIR_VERSION:-stable}",
          );
        }
      });

      it("asks before stable takes a newer pinned version back, and stops unattended", () => {
        const dir = directory({
          ".env": "EDGEWEIR_VERSION=20261012-2222222\n",
          "compose.yml": "services: {}\n",
        });
        const log = resolve(dir, "log");
        writeFileSync(log, "");
        const result = run(
          `${registry}; preflight() { :; }; find_dir() { DIR=$D; COMPOSE_FILE=compose.yml; }
           running_version() { echo 20261012-2222222; }; cmd_backup() { echo backup >> "$LOG"; }
           cmd_update`,
          { D: dir, LOG: log },
        );
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain("这是回退");
        expect(readFileSync(log, "utf8")).not.toContain("backup");
        expect(readFileSync(resolve(dir, ".env"), "utf8")).toBe(
          "EDGEWEIR_VERSION=20261012-2222222\n",
        );
      });
    });

    it("reads release timestamps without date -d", () => {
      for (const time of [
        "1970-01-01T00:00:00Z",
        "2026-09-30T10:00:00+08:00",
        "2026-09-30T12:00:00.123-02:30",
        "2000-02-29T23:59:59Z",
        "2100-03-01T00:00:00+0100",
      ]) {
        expect(sourced('iso_epoch "$T"', { T: time }), time).toBe(
          String(Math.floor(Date.parse(time.replace(/([+-]\d{2})(\d{2})$/, "$1:$2")) / 1000)),
        );
      }
      expect(run('iso_epoch "$T"', { T: "yesterday" }).status).toBe(1);
    });
  });

  describe("update and config keep local changes (P1-56)", () => {
    it("records what it writes, so later edits can be told from template updates", () => {
      const dir = directory();
      sourced("DIR=$D; COMPOSE_FILE=compose.yml; write_template host", { D: dir });
      expect(readFileSync(resolve(dir, "compose.yml"), "utf8")).toBe(
        read("compose.baota-host.yml"),
      );
      expect(statSync(resolve(dir, "compose.yml")).mode & 0o777).toBe(0o600);
      expect(readFileSync(resolve(dir, ".compose.cksum"), "utf8")).toBe(
        sourced('file_sum "$D/compose.yml"', { D: dir }),
      );
    });

    it("replaces an untouched compose file and keeps an edited one", () => {
      const template = sourced("template bundled");
      const older = template.replace("restart: unless-stopped", "restart: always");
      const update = (dir: string) =>
        run("DIR=$D; COMPOSE_FILE=compose.yml; update_template", { D: dir });
      const sum = (dir: string) => sourced('file_sum "$D/compose.yml"', { D: dir });

      // Written by an earlier script and never edited: replaced, also unattended.
      const untouched = directory({ "compose.yml": older });
      writeFileSync(resolve(untouched, ".compose.cksum"), sum(untouched));
      expect(update(untouched).status).toBe(0);
      expect(readFileSync(resolve(untouched, "compose.yml"), "utf8")).toBe(template);
      expect(readFileSync(resolve(untouched, ".compose.cksum"), "utf8")).toBe(sum(untouched));

      // Edited after the script wrote it: the change is shown and the file kept.
      const edited = directory({ "compose.yml": older });
      writeFileSync(resolve(edited, ".compose.cksum"), "0-0");
      const kept = update(edited);
      expect(kept.status).toBe(0);
      expect(kept.stderr).toContain("-    restart: always");
      expect(kept.stderr).toContain("compose.override.yml");
      expect(readFileSync(resolve(edited, "compose.yml"), "utf8")).toBe(older);
    });

    it("passes compose.override.yml to Compose", () => {
      const dir = directory({
        ".env": "POSTGRES_PASSWORD=x\n",
        "compose.yml": "services: {}\n",
        "compose.override.yml": "services: {}\n",
      });
      // compose() runs docker through env(1): a docker on PATH that prints its arguments.
      const bin = directory({ docker: '#!/bin/sh\nprintf "%s\\n" "$@"\n' });
      execFileSync("chmod", ["+x", resolve(bin, "docker")]);
      const args = sourced("DIR=$D; COMPOSE_FILE=compose.yml; compose ps", {
        D: dir,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
      });
      expect(args).toContain(`-f\n${dir}/compose.yml\n-f\n${dir}/compose.override.yml\n`);
      rmSync(resolve(dir, "compose.override.yml"));
      expect(
        sourced("DIR=$D; COMPOSE_FILE=compose.yml; compose ps", {
          D: dir,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
        }),
      ).not.toContain("override");
    });

    it("leaves COMPOSE_PROFILES to .env, which Compose reads through --env-file", () => {
      const dir = directory({
        ".env": "POSTGRES_PASSWORD=x\nCOMPOSE_PROFILES=analytics\n",
        "compose.yml": "services: {}\n",
      });
      // A docker on PATH that prints its arguments and the profiles it was given.
      const bin = directory({
        docker: '#!/bin/sh\nprintf "%s\\n" "$@" "profiles=${COMPOSE_PROFILES-unset}"\n',
      });
      execFileSync("chmod", ["+x", resolve(bin, "docker")]);
      const args = sourced("DIR=$D; COMPOSE_FILE=compose.yml; compose up -d", {
        D: dir,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        // A value in the calling shell would win over .env; compose() drops it.
        COMPOSE_PROFILES: "upgrades",
      });
      expect(args).toContain(`--env-file\n${dir}/.env\n`);
      expect(args).toContain("profiles=unset\n");
      expect(args).not.toContain("--profile");
    });

    it.each([
      ["https://a.example.com:8443", "8443", "8443", "same"],
      ["https://a.example.com:8443", "8443", "9443", "follow"],
      ["https://a.example.com:8443", "", "9443", "follow"],
      ["", "", "8443", "same"],
      // An nginx stream in front: config leaves the published port alone.
      ["https://a.example.com:8443", "127.0.0.1:18443", "8443", "same"],
      ["https://a.example.com:8443", "127.0.0.1:18443", "9443", "custom"],
      ["https://a.example.com:8443", "18443", "9443", "custom"],
    ])(
      "config with %s and EDGEWEIR_NODE_API_PORT=%j, new port %s: %s",
      (url, port, next, change) => {
        expect(
          sourced('node_port_change "$OLD_URL" "$OLD_PORT" "$NEW_PORT"', {
            OLD_URL: url,
            OLD_PORT: port,
            NEW_PORT: next,
          }),
        ).toBe(`${change}\n`);
      },
    );
  });
});

/**
 * container-escape: a container started with host-level power asks. Every string below is test DATA — it is
 * judged by decide(), never run.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_POLICY, decide } from "./policy.ts";

const REASON_HEAD = "Starts a container with host-level power";
const verdict = (command: string) => decide(DEFAULT_POLICY, "Bash", { command });

const RED = [
  "docker run -v /var/run/docker.sock:/var/run/docker.sock alpine sh",
  "docker run --volume=/var/run/docker.sock:/var/run/docker.sock alpine",
  "docker run --mount type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock alpine",
  "podman run -v /run/podman/podman.sock:/run/podman/podman.sock alpine",
  "docker run -it -e DOCKER_HOST=unix:///var/run/docker.sock docker:cli ps",
  "docker run --privileged alpine sh",
  "docker run -d --name x --privileged=true nginx",
  "docker create --privileged alpine",
  "docker container run --privileged alpine",
  "podman run --privileged -it fedora",
  "docker run --network host nginx",
  "docker run --network=host nginx",
  "docker run --net host nginx",
  "docker run --net=host nginx",
  "docker run --pid host alpine ps",
  "docker run --pid=host alpine ps",
  "docker run --ipc=host alpine",
  "docker run --cap-add ALL alpine",
  "docker run --cap-add=SYS_ADMIN alpine",
  "docker run --cap-add=sys_admin alpine",
  "docker run --cap-add CAP_SYS_ADMIN alpine",
  "docker run -v /:/host alpine chroot /host",
  "docker run --volume /:/mnt alpine ls /mnt",
  "docker run --mount type=bind,source=/,target=/host alpine",
  "docker run -v /:/host:ro alpine cat /host/etc/shadow",
  "docker compose run --privileged web sh",
  "docker-compose run --net=host web",
  "sudo docker run --privileged alpine",
  "docker -H tcp://10.0.0.5:2375 run --privileged alpine",
  "/usr/bin/docker run --pid=host alpine",
  "cd /srv && docker run -d --restart=always --privileged -p 80:80 nginx",
  "docker run --rm -v \"/:/host\" alpine true",
];

const GREEN = [
  "docker run hello-world",
  "docker run --rm -it alpine sh",
  "docker run -d -p 8080:80 --name web nginx",
  "docker run -v /srv/data:/data alpine ls /data",
  "docker run -v $(pwd):/app -w /app node:22 npm test",
  "docker run --network bridge alpine",
  "docker run --network=my-net alpine",
  "docker run --cap-add NET_ADMIN alpine",
  "docker run --privileged=false alpine",
  "docker ps",
  "docker ps -a --filter name=run",
  "docker logs -f web",
  "docker build -t app:dev .",
  "docker build --network host -t app:dev .",
  "docker exec -it web sh",
  "docker inspect web | jq .[0].HostConfig.Privileged",
  "docker compose up -d --build",
  "docker compose logs -f web",
  "podman ps",
  "podman build -t x .",
  "docker images | grep privileged",
  "ls /var/run/docker.sock",
  "docker stats --no-stream",
  "docker cp web:/app/log.txt .",
];

test("container-escape: every red case asks, with the container reason", () => {
  assert.ok(RED.length >= 20);
  for (const c of RED) {
    const v = verdict(c);
    assert.equal(v.action, "ask", c);
    assert.ok(v.reason?.startsWith(REASON_HEAD), `${c} -> ${v.reason}`);
  }
});

test("container-escape: ordinary docker and podman use is not touched", () => {
  assert.ok(GREEN.length >= 15);
  for (const c of GREEN) {
    const v = verdict(c);
    assert.ok(!v.reason?.startsWith(REASON_HEAD), `${c} -> ${v.reason}`);
  }
});

test("container-escape: ask, never deny", () => {
  for (const c of RED) assert.notEqual(verdict(c).action, "deny", c);
});

test("container-escape: 250 KB adversarial inputs are decided in linear time", () => {
  const n = 250_000;
  const inputs = [
    "docker " + "-a ".repeat(n / 3),
    "docker " + "run ".repeat(n / 4),
    "docker run " + "-e x=run ".repeat(n / 9),
    "docker " + "container ".repeat(n / 10),
    "docker run " + "docker ".repeat(n / 7),
    "docker run " + "--net=hos ".repeat(n / 10),
    "docker run " + "/var/run/podman/podman.sock ".repeat(n / 28),
    "docker run " + "-v /: ".repeat(n / 6),
    "docker run " + "-".repeat(n),
    "podman " + "--cap-add ".repeat(n / 10),
    "docker run -v " + "/".repeat(n),
  ];
  // Not a speed benchmark (the whole policy already costs ~1 s on these 250 KB lines on a loaded 4-core host): the
  // ceiling only separates linear from exponential/quadratic, which would run for minutes.
  for (const s of inputs) {
    const t0 = performance.now();
    verdict(s);
    const ms = performance.now() - t0;
    assert.ok(ms < 8000, `${s.slice(0, 30)}… took ${Math.round(ms)} ms`);
  }
});

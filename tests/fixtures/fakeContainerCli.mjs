// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// A fake docker / podman CLI for the Containers plugin's integration tests. Run as
//   node fakeContainerCli.mjs <docker|podman> <args…>
// from a docker.cmd / podman.cmd the test writes into a folder of its own (`writeFakeContainerCli`). It answers
// ps, images, volume ls and network ls (--format json) in each engine's own format, inspect, and the commands
// that change something, which only succeed. Every call is appended to calls.log next to the .cmd files
// ("docker rm web"); mode.txt there switches it to "down" (the engine is not running) or "hang" (never answers).
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const [flavour, ...args] = process.argv.slice(2)
const dir = process.env.FAKE_CONTAINER_DIR ?? process.cwd()
appendFileSync(join(dir, 'calls.log'), `${flavour} ${args.join(' ')}\n`)
const mode = existsSync(join(dir, 'mode.txt')) ? readFileSync(join(dir, 'mode.txt'), 'utf8').trim() : ''

const fail = (text, code = 1) => {
  process.stderr.write(text + '\n')
  process.exit(code)
}

if (mode === 'hang') setTimeout(() => {}, 120000)
else if (mode === 'down') {
  if (flavour === 'podman')
    fail('Cannot connect to Podman. Please verify your connection to the Linux system using `podman system connection list`, or try `podman machine init` and `podman machine start` to manage a new Linux VM\nError: unable to connect to Podman socket: failed to connect', 125)
  fail('error during connect: this error may indicate that the docker daemon is not running: Get "http://%2F%2F.%2Fpipe%2FdockerDesktopLinuxEngine/v1.47/containers/json": open //./pipe/dockerDesktopLinuxEngine: The system cannot find the file specified.')
} else run()

function run() {
  const docker = flavour !== 'podman'
  const cmd = args.filter((a) => !a.startsWith('-') && a !== 'json')
  const lines = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n'
  const array = (rows) => JSON.stringify(rows, null, 2) + '\n'
  const out = (rows) => process.stdout.write(docker ? lines(rows) : array(rows))
  const key = cmd.slice(0, ['volume', 'network', 'container', 'image', 'system'].includes(cmd[0]) ? 2 : 1).join(' ')
  switch (key) {
    case 'ps':
      return out(
        docker
          ? [
              { Command: '"/docker-entrypoint.sh nginx -g…"', CreatedAt: '2026-01-02 03:04:05 +0100 CET', ID: '0123456789ab', Image: 'nginx:latest', Names: 'web', Ports: '0.0.0.0:8080->80/tcp', State: 'running', Status: 'Up 2 hours' },
              { CreatedAt: '2026-01-01 00:00:00 +0000 UTC', ID: 'fedcba987654', Image: 'postgres:16', Names: 'db', Ports: '', State: 'exited', Status: 'Exited (0) 3 days ago' },
            ]
          : [
              { Id: '0123456789abcdef0123', Names: ['web'], Image: 'docker.io/library/nginx:latest', State: 'running', Status: 'Up 2 hours', Created: 1767319445, CreatedAt: '2 hours ago', Ports: [{ host_ip: '', container_port: 80, host_port: 8080, range: 1, protocol: 'tcp' }] },
              { Id: 'fedcba9876543210fedc', Names: ['db'], Image: 'docker.io/library/postgres:16', State: 'exited', Status: 'Exited (0) 3 days ago', Created: 1767225600, CreatedAt: '3 days ago', Ports: null },
            ],
      )
    case 'images':
      return out(
        docker
          ? [
              { CreatedAt: '2026-01-02 03:04:05 +0100 CET', ID: 'aaaaaaaaaaaa', Repository: 'nginx', Size: '187MB', Tag: 'latest' },
              { CreatedAt: '2026-01-02 03:04:05 +0100 CET', ID: 'bbbbbbbbbbbb', Repository: 'ghcr.io/org/app', Size: '1.5GB', Tag: '1.2' },
              { CreatedAt: '2026-01-02 03:04:05 +0100 CET', ID: 'cccccccccccc', Repository: '<none>', Size: '10MB', Tag: '<none>' },
              { CreatedAt: '2026-01-02 03:04:05 +0100 CET', ID: 'dddddddddddd', Repository: 'localhost:5000/tool', Size: '0B', Tag: 'dev' },
              { CreatedAt: '2026-01-02 03:04:05 +0100 CET', ID: 'eeeeeeeeeeee', Repository: 'nginx', Size: '190MB', Tag: '<none>' },
            ]
          : [
              { Id: 'aaaaaaaaaaaa1111', RepoTags: ['docker.io/library/nginx:latest', 'docker.io/library/nginx:1.27'], Size: 187000000, Created: 1767319445 },
              { Id: 'cccccccccccc2222', RepoTags: null, Size: 10000000, Created: 1767319445 },
            ],
      )
    case 'volume ls':
      return out(
        docker
          ? [{ Driver: 'local', Labels: '', Mountpoint: '/var/lib/docker/volumes/data/_data', Name: 'data', Scope: 'local' }]
          : [{ Name: 'data', Driver: 'local', Mountpoint: '/home/user/.local/share/containers/storage/volumes/data/_data', CreatedAt: '2026-01-02T03:04:05+01:00', Scope: 'local' }],
      )
    case 'network ls':
      return out(
        docker
          ? [{ CreatedAt: '2026-01-02 03:04:05.123456 +0100 CET', Driver: 'bridge', ID: '111111111111', Name: 'bridge', Scope: 'local' }]
          : [{ name: 'podman', id: '2f259bab93aaaaaaaaaa', driver: 'bridge', created: '2026-01-02T03:04:05+01:00' }],
      )
    case 'container inspect':
    case 'image inspect':
    case 'volume inspect':
    case 'network inspect': {
      const name = cmd[2]
      if (name === 'missing') fail(docker ? `Error: No such object: ${name}` : `Error: no such object: "${name}"`, docker ? 1 : 125)
      return process.stdout.write(JSON.stringify([{ Id: 'fake', Name: name, Kind: cmd[0] }], null, 4) + '\n')
    }
    case 'rm':
    case 'rmi':
    case 'start':
    case 'stop':
    case 'restart':
    case 'pull':
    case 'rename':
    case 'volume rm':
    case 'network rm':
    case 'container prune':
    case 'image prune':
    case 'volume prune':
    case 'network prune':
    case 'system prune':
      if (cmd.includes('busy')) fail(`Error response from daemon: cannot remove container "/busy": container is running: stop the container before removing or force remove`)
      return process.stdout.write(cmd.slice(1).join('\n') + '\n')
    default:
      fail(`unknown command: ${args.join(' ')}`)
  }
}

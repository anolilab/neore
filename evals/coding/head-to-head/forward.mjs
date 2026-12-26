// A TCP forwarder for the task network (`net.sh`): it listens on a port and passes every connection to ONE host and port given on the command line, nothing else.
//
//   node forward.mjs <listen port> <target host> <target port>
//
// It runs in a container that is on the closed task network and on the default bridge. An agent container on the task network can reach this container by its alias and so
// the metering proxy behind it, and no other address: the forwarder never reads what passes, and an agent cannot name another target (the target is its argument, not the traffic's).
import net from "node:net";

const [listen, host, port] = process.argv.slice(2);

if (!/^\d+$/u.test(listen ?? "") || !host || !/^\d+$/u.test(port ?? "")) {
    process.stderr.write("usage: forward.mjs <listen port> <target host> <target port>\n");
    process.exit(2);
}

net.createServer((client) => {
    const target = net.connect(Number(port), host);

    client.pipe(target).pipe(client);
    target.on("error", () => client.destroy());
    client.on("error", () => target.destroy());
}).listen(Number(listen), "0.0.0.0", () => {
    process.stderr.write(`forwarding ${listen} to ${host}:${port}\n`);
});

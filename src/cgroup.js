'use strict';
// Tempo em que o contêiner ficou parado porque passou da cota de processador da hospedagem (cgroup v2 ou v1).
// Se este número cresce, o app está lento por falta de processador contratado, não pelo código.
const fs = require('fs');

/** Total acumulado em ms, ou null se o sistema não informa. */
function contidoMs(ler = (f) => fs.readFileSync(f, 'utf8')) {
  for (const [arq, campo, porMs] of [
    ['/sys/fs/cgroup/cpu.stat', 'throttled_usec', 1000],
    ['/sys/fs/cgroup/cpu/cpu.stat', 'throttled_time', 1e6],
    ['/sys/fs/cgroup/cpu,cpuacct/cpu.stat', 'throttled_time', 1e6],
  ]) {
    try {
      const m = new RegExp(`^${campo} (\\d+)$`, 'm').exec(ler(arq));
      if (m) return Number(m[1]) / porMs;
    } catch { /* não existe neste sistema */ }
  }
  return null;
}

module.exports = { contidoMs };

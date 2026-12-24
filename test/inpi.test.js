'use strict';
const test = require('node:test');
const assert = require('node:assert');
const zlib = require('zlib');
const { procurar, xmlDoZip, exigeAcao, orientacao, rpiEstimada } = require('../src/inpi');

const XML = `<?xml version="1.0" encoding="UTF-8" ?>
<revista numero="2930" data="02/03/2027">
  <processo numero="111111111"><despachos><despacho codigo="IPAS029" nome="Deferimento do pedido"/></despachos></processo>
  <processo numero="946096538" data-deposito="30/11/2026">
    <despachos>
      <despacho codigo="IPAS136" nome="Exigência de mérito">
        <texto-complementar>Apresentar especificação &quot;adequada&quot;.</texto-complementar>
      </despacho>
    </despachos>
  </processo>
  <processo numero="946096619"><despachos><despacho codigo="IPAS009" nome="Publicação de pedido de registro para oposição (exame formal concluído)"/></despachos></processo>
</revista>`;

// Monta um .zip mínimo (um arquivo, deflate) como os da RPI.
function zip(nome, conteudo) {
  const dados = zlib.deflateRawSync(Buffer.from(conteudo));
  const n = Buffer.from(nome);
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8);
  local.writeUInt32LE(dados.length, 18); local.writeUInt32LE(Buffer.byteLength(conteudo), 22); local.writeUInt16LE(n.length, 26);
  const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(8, 10);
  central.writeUInt32LE(dados.length, 20); central.writeUInt16LE(n.length, 28); central.writeUInt32LE(0, 42);
  const inicioCentral = 30 + n.length + dados.length;
  const fim = Buffer.alloc(22); fim.writeUInt32LE(0x06054b50, 0); fim.writeUInt16LE(1, 8); fim.writeUInt16LE(1, 10);
  fim.writeUInt32LE(46 + n.length, 12); fim.writeUInt32LE(inicioCentral, 16);
  return Buffer.concat([local, n, dados, central, n, fim]);
}

test('lê o XML de dentro do .zip da RPI e acha os despachos dos processos monitorados', async () => {
  const xml = await xmlDoZip(zip('RM2930.xml', XML));
  const { data, achados } = procurar(xml, ['946096538', '946096619', '999999999']);
  assert.strictEqual(data, '2027-03-02');
  assert.strictEqual(achados.length, 2);
  assert.deepStrictEqual(achados[0], { processo: '946096538', codigo: 'IPAS136', nome: 'Exigência de mérito', complemento: 'Apresentar especificação "adequada".' });
  assert.strictEqual(achados[1].codigo, 'IPAS009');
});

test('classifica o que pede atenção', () => {
  assert.ok(exigeAcao({ nome: 'Exigência de mérito' }));
  assert.ok(exigeAcao({ nome: 'Notificação de oposição' }));
  assert.ok(exigeAcao({ nome: 'Indeferimento do pedido' }));
  assert.ok(!exigeAcao({ nome: 'Publicação de pedido de registro para oposição (exame formal concluído)' }));
  assert.ok(!exigeAcao({ nome: 'Deferimento do pedido' }));
  assert.match(orientacao({ nome: 'Deferimento do pedido' }), /taxa de concessão/);
});

test('estima o número da RPI pela data (toda terça)', () => {
  assert.strictEqual(rpiEstimada(Date.UTC(2026, 11, 1, 12)), 2917);
  assert.strictEqual(rpiEstimada(Date.UTC(2026, 11, 8, 12)), 2918);
});

<?php
// Test della VMC («vm», sola lettura): stato salvato, campi non noti a null, valori sbagliati, invio senza linee, elenco del pannello.
// Uso: php test/vmc_test.php   (PHP 7.4 e 8.3, database SQLite in memoria)
putenv('CASA_TEST_DSN=sqlite::memory:');
define('CASA_INSTALLA', true);
require __DIR__ . '/../consumi/lib.php';

$fails = 0;
function ok($cond, $what) {
    global $fails;
    echo ($cond ? 'ok   ' : 'NO   ') . $what . "\n";
    if (!$cond) {
        $fails++;
    }
}

casa_create_schema();
casa_upgrade();
$key = str_repeat('ab12', 16);
foreach (['vmc-a1b2c3', 'presa-a1b2c3'] as $id) {
    casa_query('INSERT INTO casa_dispositivi (device_id, nome, chiave, aggiunto, casa) VALUES (?, ?, ?, ?, 1)', [$id, $id, $key, 0]);
}
$vm = ['st' => 1, 've' => 2, 'ri' => 198, 'im' => 165, 'ex' => 83, 'es' => 132, 'v1' => 56, 'v2' => 70, 'bt' => 0, 'pd' => 0, 'so' => 150];
$linea = [['n' => 'VMC', 'on' => true, 'ok' => true, 'w' => 72.5, 'i' => 640.0, 'e' => 0]];

$now = 1765890000;
$n = 1000;
function send($id, array $extra, $c = null) {
    global $key, $now, $n, $linea;
    $now += 60;
    $m = ['id' => $id, 'boot' => 1765800000, 't' => $now, 'c' => $c === null ? $linea : $c, 'cs' => 0, 'n' => ++$n] + $extra;
    $body = json_encode($m);
    return casa_ingest($body, hash_hmac('sha256', $body, $key), $now);
}
function vmc($id) {
    $v = casa_query('SELECT vmc FROM casa_dispositivi WHERE device_id = ?', [$id])->fetchColumn();
    return $v === null || $v === false ? null : json_decode($v, true);
}

// 1. Stato completo con la linea della presa.
$r = send('vmc-a1b2c3', ['vm' => $vm]);
ok($r[0] === 200, 'vmc: 200 ok');
$v = vmc('vmc-a1b2c3');
ok($v === $vm, 'vmc: stato salvato uguale');
$list = casa_vmc_devices(1);
ok(count($list) === 1 && $list[0]['id'] === 'vmc-a1b2c3' && $list[0]['w'] === 72.5 && $list[0]['vm']['ve'] === 2, 'pannello: VMC con i watt della presa');

// 2. Valori «non noti» (il minimo di ogni campo) e campi mancanti diventano null.
send('vmc-a1b2c3', ['vm' => ['st' => 0, 've' => 0, 'ri' => -999, 'im' => 170, 'v1' => -1, 'bt' => -1, 'so' => -999]]);
$v = vmc('vmc-a1b2c3');
ok($v['st'] === 0 && $v['ve'] === null && $v['ri'] === null && $v['im'] === 170 && $v['v1'] === null && $v['bt'] === null && $v['so'] === null
    && $v['ex'] === null && $v['pd'] === null, 'vmc: non noti e mancanti = null');

// 3. Valori fuori dai limiti o del tipo sbagliato: quel campo a null, il resto resta.
send('vmc-a1b2c3', ['vm' => ['st' => 2, 've' => 7, 'ri' => '198', 'im' => 165.5, 'v1' => 150, 'v2' => 70]]);
$v = vmc('vmc-a1b2c3');
ok($v['st'] === 2 && $v['ve'] === null && $v['ri'] === null && $v['im'] === null && $v['v1'] === null && $v['v2'] === 70, 'vmc: campi sbagliati = null');

// 4. Stato non valido: la VMC sparisce dal pannello, l'energia continua ad arrivare.
$r = send('vmc-a1b2c3', ['vm' => ['st' => 5]]);
ok($r[0] === 200 && vmc('vmc-a1b2c3') === null && casa_vmc_devices(1) === [], 'vmc: st sbagliato = nessuna scheda, invio accettato');
$r = send('vmc-a1b2c3', ['vm' => 'accesa']);
ok($r[0] === 200 && vmc('vmc-a1b2c3') === null, 'vmc: vm non oggetto = nessuna scheda');

// 5. Presa irraggiungibile: invio senza linee ma con «vm» accettato.
$r = send('vmc-a1b2c3', ['vm' => $vm], []);
ok($r[0] === 200 && vmc('vmc-a1b2c3') === $vm, 'vmc: invio senza linee accettato');
$r = send('vmc-a1b2c3', [], []);
ok($r[0] === 400, 'senza linee, sonde, r né vm: rifiutato come prima');

// 6. Dispositivi senza «vm» non cambiano e non compaiono fra le VMC.
$r = send('presa-a1b2c3', []);
ok($r[0] === 200 && vmc('presa-a1b2c3') === null && count(casa_vmc_devices(1)) === 1, 'presa normale: nessuna scheda VMC');

// 7. Sito già installato: casa_upgrade aggiunge la colonna vmc.
$db = casa_db();
$db->exec('DROP TABLE casa_dispositivi');
casa_create_schema();   // tabella come appena installata, senza le colonne aggiunte dopo
$prima = array_column($db->query('PRAGMA table_info(casa_dispositivi)')->fetchAll(), 'name');
casa_upgrade();
$cols = array_column($db->query('PRAGMA table_info(casa_dispositivi)')->fetchAll(), 'name');
ok(!in_array('vmc', $prima, true) && in_array('vmc', $cols, true), 'casa_upgrade aggiunge la colonna vmc');

echo $fails ? "\n$fails test falliti\n" : "\nTutti i test passati\n";
exit($fails ? 1 : 0);

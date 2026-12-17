<?php
// Shared database and ingest logic. SQL stays portable so tests can run on SQLite.
date_default_timezone_set('Europe/Rome');
const CASA_MAX_SKEW = 300;
const CASA_MAX_BODY = 2048;   // la caldaia manda anche le sue fasce
const CASA_MAX_REJECTED = 20;
const CASA_MAX_CHANNELS = 8;
const CASA_BOOT_TOLERANCE = 5;
const CASA_TOTAL = 'total';
const CASA_MAX_FAILS = 5;
const CASA_LOCK_SECONDS = 900;
const CASA_DEFAULT_HOUSE = 'Casa';
// The first account, created at activation, also manages the other accounts.
const CASA_ADMIN = 1;

// Su un hosting diverso da Altervista l'installazione scrive config.php; senza quel file valgono i valori di Altervista.
function casa_config() {
    $file = __DIR__ . '/config.php';
    $c = is_file($file) ? include $file : [];
    return (is_array($c) ? $c : []) + ['dsn' => 'mysql:host=localhost;dbname=my_oremic;charset=utf8mb4', 'utente' => 'oremic',
        'password' => '', 'percorso' => '/consumi', 'mittente' => 'noreply@oremic.altervista.org'];
}

// Pacchetto installabile: finché manca config.php il sito manda all'installazione.
if (!defined('CASA_INSTALLA') && is_dir(__DIR__ . '/installa') && !is_file(__DIR__ . '/config.php')) {
    header('Location: installa/');
    exit;
}

// Al primo accesso riuscito dopo l'installazione la cartella installa si cancella: true se non c'è (più).
function casa_remove_installa($dir = null) {
    $dir = $dir === null ? __DIR__ . '/installa' : $dir;
    if (!is_dir($dir)) {
        return true;
    }
    foreach (scandir($dir) ?: [] as $f) {
        if ($f !== '.' && $f !== '..') {
            is_dir("$dir/$f") ? casa_remove_installa("$dir/$f") : @unlink("$dir/$f");
        }
    }
    @rmdir($dir);
    clearstatcache();
    return !is_dir($dir);
}

function casa_db() {
    static $pdo = null;
    if ($pdo === null) {
        $options = [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            PDO::ATTR_EMULATE_PREPARES => false,
        ];
        $test = getenv('CASA_TEST_DSN');
        // Altervista's database has no password and only accepts this site's own connections.
        $c = $test ? null : casa_config();
        $pdo = $test ? new PDO($test, null, null, $options) : new PDO($c['dsn'], $c['utente'], $c['password'], $options);
    }
    return $pdo;
}

function casa_create_schema() {
    $db = casa_db();
    $engine = $db->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql' ? ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4' : '';
    $tables = [
        'casa_utenti (id INT NOT NULL PRIMARY KEY, username VARCHAR(64) NOT NULL, hash VARCHAR(255) NOT NULL,
            fails INT NOT NULL DEFAULT 0, locked_until INT NOT NULL DEFAULT 0)',
        'casa_case (id INT NOT NULL PRIMARY KEY, utente INT NOT NULL, nome VARCHAR(40) NOT NULL, bridge_dash INT NOT NULL DEFAULT 1,
            potenza INT NULL, avvisi_en INT NOT NULL DEFAULT 1, energia_d VARCHAR(10) NULL)',
        'casa_dispositivi (device_id VARCHAR(32) NOT NULL PRIMARY KEY, nome VARCHAR(40) NOT NULL, chiave CHAR(64) NOT NULL,
            attivo INT NOT NULL DEFAULT 1, aggiunto INT NOT NULL, last_t INT NULL, last_boot INT NULL, v DOUBLE NULL, casa INT NULL,
            stanza INT NULL, ordine INT NOT NULL DEFAULT 0, temp DOUBLE NULL, umid DOUBLE NULL,
            fw VARCHAR(16) NULL, fw_disp VARCHAR(16) NULL, modello VARCHAR(32) NULL, rssi INT NULL, acceso_s INT NULL,
            agg VARCHAR(16) NULL, agg_t INT NULL, rele INT NULL, uscite VARCHAR(8) NULL, ip VARCHAR(15) NULL, cs INT NULL,
            veloce_t INT NULL, cmd VARCHAR(8) NULL, cmd_t INT NULL, wifi_ch INT NULL, mac VARCHAR(12) NULL, tapp VARCHAR(24) NULL,
            pi_t INT NULL, sito INT NULL, stanza_sonda INT NULL, cald_x TEXT NULL)',
        // Shelly Cloud of a house: the key never leaves the database. One request at a time per house ("prossima").
        'casa_cloud (casa INT NOT NULL PRIMARY KEY, server VARCHAR(64) NOT NULL, chiave VARCHAR(300) NOT NULL, errore VARCHAR(120) NULL,
            ok_t INT NULL, letto_t INT NOT NULL DEFAULT 0, prossima DOUBLE NOT NULL DEFAULT 0, lista TEXT NULL, lista_t INT NULL)',
        // Rooms only arrange the tiles of a house: totals and reports ignore them.
        'casa_stanze (id INT NOT NULL PRIMARY KEY, casa INT NOT NULL, nome VARCHAR(40) NOT NULL, ordine INT NOT NULL DEFAULT 0)',
        'casa_rifiutati (device_id VARCHAR(32) NOT NULL PRIMARY KEY, t INT NOT NULL, motivo VARCHAR(32) NOT NULL, volte INT NOT NULL)',
        // One row per measured line: updated every minute, never growing.
        'casa_canali (device_id VARCHAR(32) NOT NULL, canale INT NOT NULL, nome VARCHAR(24) NOT NULL, nel_totale INT NOT NULL DEFAULT 1,
            acceso INT NOT NULL DEFAULT 1, w DOUBLE NULL, a DOUBLE NULL, ti DOUBLE NULL, te DOUBLE NULL, sb DOUBLE NULL, PRIMARY KEY (device_id, canale))',
        // Average price per kWh of a house, valid from a date until the next one.
        'casa_tariffe (casa INT NOT NULL, dal CHAR(10) NOT NULL, prezzo DOUBLE NOT NULL, PRIMARY KEY (casa, dal))',
        // The archive: one row per line per hour, kept by the house it was measured in.
        'casa_ore (device_id VARCHAR(32) NOT NULL, canale INT NOT NULL, ora INT NOT NULL, i DOUBLE NOT NULL DEFAULT 0,
            e DOUBLE NOT NULL DEFAULT 0, pk DOUBLE NOT NULL DEFAULT 0, n INT NOT NULL DEFAULT 0, casa INT NULL,
            wmin DOUBLE NULL, nk INT NOT NULL DEFAULT 0, nr INT NOT NULL DEFAULT 0, na INT NOT NULL DEFAULT 0, PRIMARY KEY (device_id, canale, ora))',
        // Bridge Matter: last state, never growing, and its recent events.
        'casa_bridge (device_id VARCHAR(32) NOT NULL PRIMARY KEY, t INT NOT NULL, boot BIGINT NOT NULL, n INT NOT NULL,
            dati TEXT NOT NULL, assente INT NOT NULL DEFAULT 0, veloce INT NOT NULL DEFAULT 0)',
        // Commands from the panel, picked up by the bridge in the reply to its state.
        'casa_comandi (q INT NOT NULL PRIMARY KEY, device_id VARCHAR(32) NOT NULL, i INT NOT NULL, v INT NOT NULL,
            t INT NOT NULL, stato VARCHAR(10) NOT NULL)',
        // Temperature and humidity of an add-on probe, one row per device per hour like the energy.
        'casa_clima (device_id VARCHAR(32) NOT NULL, ora INT NOT NULL, casa INT NULL, tn INT NOT NULL DEFAULT 0, ts DOUBLE NOT NULL DEFAULT 0,
            tmin DOUBLE NULL, tmax DOUBLE NULL, hn INT NOT NULL DEFAULT 0, hs DOUBLE NOT NULL DEFAULT 0, hmin DOUBLE NULL, hmax DOUBLE NULL,
            PRIMARY KEY (device_id, ora))',
        'casa_eventi (device_id VARCHAR(32) NOT NULL, t INT NOT NULL, testo VARCHAR(200) NOT NULL)',
        // The bridge's own devices as arranged in the panel: order and room, by their place on the bridge.
        'casa_matter (device_id VARCHAR(32) NOT NULL, i INT NOT NULL, stanza INT NULL, ordine INT NOT NULL DEFAULT 0, nascosto INT NULL,
            chi VARCHAR(64) NULL, PRIMARY KEY (device_id, i))',
        // Where an account gets its alerts, and the secret of its periodic check.
        'casa_avvisi (utente INT NOT NULL PRIMARY KEY, email VARCHAR(120) NULL, token CHAR(32) NOT NULL)',
        // Caldaia (scheda OpenTherm): un punto ogni 5 minuti tenuto un anno (decimi di grado; fl bit 0 termosifoni,
        // 1 fiamma, 2 guasto, 3 acqua calda, 4 sbrinamento della pompa di calore; x1, x2 dati in più: biomassa fumi e puffer alto,
        // pompa di calore aria esterna e COP) e i guasti con inizio, fine (NULL = in corso) e codici OpenTherm ID 5.
        'casa_cald_storico (device_id VARCHAR(32) NOT NULL, t INT NOT NULL, st INT NULL, tg INT NULL, es INT NULL, sn INT NULL,
            me INT NULL, ma INT NULL, ri INT NULL, po INT NULL, fl INT NOT NULL DEFAULT 0, x1 INT NULL, x2 INT NULL, PRIMARY KEY (device_id, t))',
        'casa_cald_guasti (device_id VARCHAR(32) NOT NULL, t INT NOT NULL, fine INT NULL, gf INT NOT NULL, gk INT NOT NULL,
            PRIMARY KEY (device_id, t))',
    ];
    foreach ($tables as $table) {
        $db->exec("CREATE TABLE IF NOT EXISTS $table$engine");
    }
}

// Brings a single-account panel to houses. Safe to repeat and to race: every step checks first.
function casa_upgrade() {
    $db = casa_db();
    $columns = [['casa_dispositivi', 'casa', 'INT NULL'], ['casa_ore', 'casa', 'INT NULL'],
        ['casa_dispositivi', 'stanza', 'INT NULL'], ['casa_dispositivi', 'ordine', 'INT NOT NULL DEFAULT 0'],
        ['casa_dispositivi', 'temp', 'DOUBLE NULL'], ['casa_dispositivi', 'umid', 'DOUBLE NULL'], ['casa_matter', 'nascosto', 'INT NULL'],
        // What the device declares about its firmware, and an install requested from the panel.
        ['casa_dispositivi', 'fw', 'VARCHAR(16) NULL'], ['casa_dispositivi', 'fw_disp', 'VARCHAR(16) NULL'],
        ['casa_dispositivi', 'modello', 'VARCHAR(32) NULL'], ['casa_dispositivi', 'rssi', 'INT NULL'],
        ['casa_dispositivi', 'acceso_s', 'INT NULL'], ['casa_dispositivi', 'agg', 'VARCHAR(16) NULL'], ['casa_dispositivi', 'agg_t', 'INT NULL'],
        // Relay state of a device that switches (null: not sent), and whether the bridge's devices join the house dashboard.
        ['casa_dispositivi', 'rele', 'INT NULL'], ['casa_case', 'bridge_dash', 'INT NOT NULL DEFAULT 1'],
        // Outputs, address and commands from the panel without a bridge (allowed on the device: cs).
        ['casa_dispositivi', 'uscite', 'VARCHAR(8) NULL'], ['casa_dispositivi', 'ip', 'VARCHAR(15) NULL'], ['casa_dispositivi', 'cs', 'INT NULL'],
        ['casa_dispositivi', 'veloce_t', 'INT NULL'], ['casa_dispositivi', 'cmd', 'VARCHAR(8) NULL'], ['casa_dispositivi', 'cmd_t', 'INT NULL'],
        ['casa_dispositivi', 'wifi_ch', 'INT NULL'], ['casa_dispositivi', 'mac', 'VARCHAR(12) NULL'], ['casa_dispositivi', 'tapp', 'VARCHAR(24) NULL'],
        // Shelly Cloud: last send of the bridge for a cloud- device, and devices the site itself reads from the cloud.
        ['casa_dispositivi', 'pi_t', 'INT NULL'], ['casa_dispositivi', 'sito', 'INT NULL'],
        // Pannello Shelly Cloud: casa scelta solo per l'ordine degli Shelly non aggiunti (JSON id cloud → casa).
        ['casa_cloud', 'gruppi', 'TEXT NULL'],
        // Clima ed Energia del sito: stanza della sonda (se sta altrove), potenza del contratto, avvisi dei consumi.
        ['casa_dispositivi', 'stanza_sonda', 'INT NULL'], ['casa_case', 'potenza', 'INT NULL'],
        // Climatizzazione: stato del condizionatore mandato dal Wemos clima (JSON già controllato).
        ['casa_dispositivi', 'clima', 'TEXT NULL'],
        // Caldaia (scheda OpenTherm): stato e termostato (JSON già controllato), fasce chieste dal pannello e quando.
        ['casa_dispositivi', 'cald', 'TEXT NULL'], ['casa_dispositivi', 'cald_f', 'VARCHAR(400) NULL'], ['casa_dispositivi', 'cald_ft', 'INT NULL'],
        ['casa_case', 'avvisi_en', 'INT NOT NULL DEFAULT 1'], ['casa_case', 'energia_d', 'VARCHAR(10) NULL'],
        // Ore in funzione: minimo dell'ora, campioni col relè noto / acceso / sopra lo stand-by della linea (sb).
        ['casa_ore', 'wmin', 'DOUBLE NULL'], ['casa_ore', 'nk', 'INT NOT NULL DEFAULT 0'], ['casa_ore', 'nr', 'INT NOT NULL DEFAULT 0'],
        ['casa_ore', 'na', 'INT NOT NULL DEFAULT 0'], ['casa_canali', 'sb', 'DOUBLE NULL'],
        // Chi sta a un posto del bridge: se il posto passa a un altro dispositivo, la sua stanza non resta.
        ['casa_matter', 'chi', 'VARCHAR(64) NULL'],
        // Caldaia a biomassa e pompa di calore aria-acqua: dati in più («bm» o «pc», JSON già controllato) e loro storico.
        ['casa_dispositivi', 'cald_x', 'TEXT NULL'], ['casa_cald_storico', 'x1', 'INT NULL'], ['casa_cald_storico', 'x2', 'INT NULL'],
        // VMC (ventilazione con recupero di calore): ultimo stato «vm», JSON già controllato.
        ['casa_dispositivi', 'vmc', 'TEXT NULL']];
    foreach ($columns as list($table, $column, $type)) {
        try {
            $db->query("SELECT $column FROM $table WHERE 1 = 0");
        } catch (PDOException $e) {
            casa_create_schema();
            try {
                $db->exec("ALTER TABLE $table ADD COLUMN $column $type");
            } catch (PDOException $e) {
                // Another request added it first.
            }
        }
    }
    foreach (['casa_avvisi', 'casa_matter', 'casa_clima', 'casa_cloud', 'casa_cald_storico', 'casa_cald_guasti'] as $table) {
        try {
            $db->query("SELECT 1 FROM $table WHERE 1 = 0");
        } catch (PDOException $e) {
            casa_create_schema(); // Tables added with the bridge status and its arrangement.
        }
    }
    if (!casa_query('SELECT 1 FROM casa_utenti WHERE id = ?', [CASA_ADMIN])->fetch()
        || casa_query('SELECT 1 FROM casa_case WHERE utente = ?', [CASA_ADMIN])->fetch()) {
        return;
    }
    // The existing data all belongs to the first account: it moves into its first house.
    $db->beginTransaction();
    try {
        casa_query('INSERT INTO casa_case (id, utente, nome) VALUES (1, ?, ?)', [CASA_ADMIN, CASA_DEFAULT_HOUSE]);
        casa_query('UPDATE casa_dispositivi SET casa = 1 WHERE casa IS NULL');
        casa_query('UPDATE casa_ore SET casa = 1 WHERE casa IS NULL');
        $db->commit();
    } catch (PDOException $e) {
        $db->rollBack();
        return;
    }
    try {
        $old = $db->query('SELECT dal, prezzo FROM casa_prezzi')->fetchAll();
    } catch (PDOException $e) {
        $old = []; // Activated before prices existed.
    }
    foreach ($old as $row) {
        casa_set_price(1, $row['dal'], $row['prezzo']);
    }
}

function casa_prices($house) {
    return array_map(function ($row) {
        return ['from' => $row['dal'], 'start' => strtotime($row['dal'] . ' 00:00:00'), 'price' => (float) $row['prezzo']];
    }, casa_query('SELECT dal, prezzo FROM casa_tariffe WHERE casa = ? ORDER BY dal DESC', [$house])->fetchAll());
}

function casa_price_at(array $prices, $t) {
    foreach ($prices as $price) {
        if ($t >= $price['start']) {
            return $price['price'];
        }
    }
    return null;
}

function casa_valid_price($from, $price) {
    if (!is_string($from) || !preg_match('/\A(\d{4})-(\d{2})-(\d{2})\z/', $from, $m) || !checkdate((int) $m[2], (int) $m[3], (int) $m[1])) {
        return false;
    }
    return is_numeric($price) && $price > 0 && $price <= 10;
}

function casa_set_price($house, $from, $price) {
    casa_query('DELETE FROM casa_tariffe WHERE casa = ? AND dal = ?', [$house, $from]);
    casa_query('INSERT INTO casa_tariffe (casa, dal, prezzo) VALUES (?, ?, ?)', [$house, $from, (float) $price]);
}

function casa_activated() {
    try {
        return (bool) casa_db()->query('SELECT 1 FROM casa_utenti')->fetch();
    } catch (PDOException $e) {
        return false; // Tables do not exist before first activation.
    }
}

function casa_account($id) {
    $row = casa_query('SELECT * FROM casa_utenti WHERE id = ?', [(int) $id])->fetch();
    return $row ?: null;
}

function casa_is_admin(array $account) {
    return (int) $account['id'] === CASA_ADMIN;
}

function casa_next_id($table) {
    return (int) casa_db()->query("SELECT COALESCE(MAX(id), 0) + 1 FROM $table")->fetchColumn();
}

function casa_valid_username($name) {
    return is_string($name) && preg_match('/\A[^\x00-\x1f\x7f\s][^\x00-\x1f\x7f]{0,63}\z/u', $name) === 1;
}

// Every account starts with one house, so devices always have somewhere to go.
function casa_add_account($name, $password, $id = null) {
    $name = trim((string) $name);
    if (!casa_valid_username($name) || strlen((string) $password) < 10) {
        throw new InvalidArgumentException('Serve un nome utente (massimo 64 caratteri) e una password di almeno 10 caratteri.');
    }
    if (casa_query('SELECT 1 FROM casa_utenti WHERE LOWER(username) = LOWER(?)', [$name])->fetch()) {
        throw new InvalidArgumentException('Nome utente già in uso.');
    }
    $db = casa_db();
    $db->beginTransaction();
    try {
        $id = $id === null ? casa_next_id('casa_utenti') : $id;
        casa_query('INSERT INTO casa_utenti (id, username, hash) VALUES (?, ?, ?)', [$id, $name, password_hash($password, PASSWORD_DEFAULT)]);
        casa_query('INSERT INTO casa_case (id, utente, nome) VALUES (?, ?, ?)', [casa_next_id('casa_case'), $id, CASA_DEFAULT_HOUSE]);
        $db->commit();
    } catch (PDOException $e) {
        $db->rollBack();
        throw $e;
    }
    return $id;
}

function casa_accounts() {
    return casa_db()->query('SELECT u.id, u.username, (SELECT COUNT(*) FROM casa_case c WHERE c.utente = u.id) AS case_n,
        (SELECT COUNT(*) FROM casa_dispositivi d JOIN casa_case c ON c.id = d.casa WHERE c.utente = u.id) AS dispositivi_n
        FROM casa_utenti u ORDER BY u.id')->fetchAll();
}

function casa_set_password($id, $password) {
    if (strlen((string) $password) < 10) {
        throw new InvalidArgumentException('Password troppo corta: minimo 10 caratteri.');
    }
    casa_query('UPDATE casa_utenti SET hash = ?, fails = 0, locked_until = 0 WHERE id = ?', [password_hash($password, PASSWORD_DEFAULT), $id]);
}

// Removing an account removes its houses, devices and history: nothing is left for another account to inherit.
function casa_remove_account($id) {
    if ((int) $id === CASA_ADMIN) {
        throw new InvalidArgumentException('L’account principale non si può eliminare.');
    }
    $db = casa_db();
    $db->beginTransaction();
    try {
        $houses = 'SELECT id FROM casa_case WHERE utente = ?';
        casa_query("DELETE FROM casa_canali WHERE device_id IN (SELECT device_id FROM casa_dispositivi WHERE casa IN ($houses))", [$id]);
        casa_query("DELETE FROM casa_rifiutati WHERE device_id IN (SELECT device_id FROM casa_dispositivi WHERE casa IN ($houses))", [$id]);
        foreach (['casa_dispositivi', 'casa_tariffe', 'casa_ore', 'casa_clima', 'casa_stanze'] as $table) {
            casa_query("DELETE FROM $table WHERE casa IN ($houses)", [$id]);
        }
        casa_query('DELETE FROM casa_case WHERE utente = ?', [$id]);
        casa_query('DELETE FROM casa_utenti WHERE id = ?', [$id]);
        $db->commit();
    } catch (PDOException $e) {
        $db->rollBack();
        throw $e;
    }
}

// Returns [account id or null, error message].
function casa_login($name, $password, $now) {
    $row = casa_query('SELECT * FROM casa_utenti WHERE LOWER(username) = LOWER(?)', [trim((string) $name)])->fetch();
    if (!$row || !hash_equals($row['username'], trim((string) $name))) {
        password_verify((string) $password, password_hash('-', PASSWORD_DEFAULT)); // Same time as a real check.
        return [null, 'Nome utente o password errati.'];
    }
    if ($row['locked_until'] > $now) {
        return [null, 'Troppi tentativi: riprova tra qualche minuto.'];
    }
    if (password_verify((string) $password, $row['hash'])) {
        casa_query('UPDATE casa_utenti SET fails = 0, locked_until = 0 WHERE id = ?', [$row['id']]);
        return [(int) $row['id'], ''];
    }
    $fails = $row['fails'] + 1;
    $locked = $fails >= CASA_MAX_FAILS;
    casa_query('UPDATE casa_utenti SET fails = ?, locked_until = ? WHERE id = ?', [$locked ? 0 : $fails, $locked ? $now + CASA_LOCK_SECONDS : 0, $row['id']]);
    return [null, 'Nome utente o password errati.'];
}

function casa_houses($account) {
    return array_map(function ($row) {
        return ['id' => (int) $row['id'], 'name' => $row['nome'], 'devices' => (int) $row['n']];
    }, casa_query('SELECT c.id, c.nome, (SELECT COUNT(*) FROM casa_dispositivi d WHERE d.casa = c.id) AS n
        FROM casa_case c WHERE c.utente = ? ORDER BY c.id', [$account])->fetchAll());
}

// Ownership checks: a house or device of another account reads as missing.
function casa_house($account, $id) {
    $row = casa_query('SELECT * FROM casa_case WHERE id = ? AND utente = ?', [(int) $id, $account])->fetch();
    return $row ?: null;
}

function casa_device($account, $id) {
    $row = casa_query('SELECT d.* FROM casa_dispositivi d JOIN casa_case c ON c.id = d.casa WHERE d.device_id = ? AND c.utente = ?',
        [(string) $id, $account])->fetch();
    return $row ?: null;
}

function casa_add_house($account, $name) {
    $name = trim((string) $name);
    if (!casa_valid_name($name)) {
        throw new InvalidArgumentException('Nome non valido: da 1 a 40 caratteri');
    }
    $id = casa_next_id('casa_case');
    casa_query('INSERT INTO casa_case (id, utente, nome) VALUES (?, ?, ?)', [$id, $account, $name]);
    return $id;
}

function casa_rename_house($account, $id, $name) {
    $name = trim((string) $name);
    if (!casa_valid_name($name)) {
        throw new InvalidArgumentException('Nome non valido: da 1 a 40 caratteri');
    }
    casa_query('UPDATE casa_case SET nome = ? WHERE id = ? AND utente = ?', [$name, (int) $id, $account]);
}

// A house goes only when empty, and an account always keeps one.
function casa_remove_house($account, $id) {
    if (!casa_house($account, $id)) {
        throw new InvalidArgumentException('Casa non trovata');
    }
    if (count(casa_houses($account)) < 2) {
        throw new InvalidArgumentException('Serve almeno una casa: creane un’altra prima di eliminare questa.');
    }
    if (casa_query('SELECT 1 FROM casa_dispositivi WHERE casa = ?', [(int) $id])->fetch()) {
        throw new InvalidArgumentException('La casa ha ancora dispositivi: spostali o rimuovili prima.');
    }
    foreach (['casa_tariffe', 'casa_ore', 'casa_clima', 'casa_stanze'] as $table) {
        casa_query("DELETE FROM $table WHERE casa = ?", [(int) $id]);
    }
    casa_query('DELETE FROM casa_case WHERE id = ? AND utente = ?', [(int) $id, $account]);
}

function casa_add_device($house, $id, $name, $key) {
    if (casa_query('SELECT 1 FROM casa_dispositivi WHERE device_id = ?', [$id])->fetch()) {
        throw new InvalidArgumentException('Dispositivo già registrato');
    }
    $name = trim((string) $name);
    casa_query('INSERT INTO casa_dispositivi (device_id, nome, chiave, attivo, aggiunto, casa) VALUES (?, ?, ?, 1, ?, ?)',
        [$id, $name === '' ? $id : substr($name, 0, 40), $key, time(), (int) $house]);
    casa_query('DELETE FROM casa_rifiutati WHERE device_id = ?', [$id]);
}

// Past hours stay with the house they were measured in; the hour in progress finishes there too.
// Rooms belong to a house, so a moved device starts outside any room.
function casa_move_device($id, $house) {
    casa_query('UPDATE casa_dispositivi SET casa = ?, stanza = NULL WHERE device_id = ?', [(int) $house, $id]);
}

function casa_rooms($house) {
    return array_map(function ($row) {
        return ['id' => (int) $row['id'], 'name' => $row['nome']];
    }, casa_query('SELECT id, nome FROM casa_stanze WHERE casa = ? ORDER BY ordine, id', [(int) $house])->fetchAll());
}

function casa_room($house, $id) {
    $row = casa_query('SELECT * FROM casa_stanze WHERE id = ? AND casa = ?', [(int) $id, (int) $house])->fetch();
    return $row ?: null;
}

function casa_add_room($house, $name) {
    $name = trim((string) $name);
    if (!casa_valid_name($name)) {
        throw new InvalidArgumentException('Nome non valido: da 1 a 40 caratteri');
    }
    $id = casa_next_id('casa_stanze');
    $last = (int) casa_query('SELECT COALESCE(MAX(ordine), 0) FROM casa_stanze WHERE casa = ?', [(int) $house])->fetchColumn();
    casa_query('INSERT INTO casa_stanze (id, casa, nome, ordine) VALUES (?, ?, ?, ?)', [$id, (int) $house, $name, $last + 1]);
    return $id;
}

function casa_rename_room($house, $id, $name) {
    $name = trim((string) $name);
    if (!casa_valid_name($name)) {
        throw new InvalidArgumentException('Nome non valido: da 1 a 40 caratteri');
    }
    casa_query('UPDATE casa_stanze SET nome = ? WHERE id = ? AND casa = ?', [$name, (int) $id, (int) $house]);
}

// Its devices stay in the house, outside any room.
function casa_remove_room($house, $id) {
    casa_query('UPDATE casa_dispositivi SET stanza = NULL WHERE stanza = ? AND casa = ?', [(int) $id, (int) $house]);
    casa_query('UPDATE casa_matter SET stanza = NULL WHERE stanza = ?', [(int) $id]);
    casa_query('DELETE FROM casa_stanze WHERE id = ? AND casa = ?', [(int) $id, (int) $house]);
}

// Saves the arrangement shown on screen: rooms in order, then each device with its room in order.
// Anything outside the house is skipped, so a forged list cannot touch another house.
function casa_set_layout($house, array $rooms, array $devices) {
    $known = array_column(casa_rooms($house), 'id');
    $db = casa_db();
    $db->beginTransaction();
    try {
        foreach (array_values($rooms) as $n => $room) {
            casa_query('UPDATE casa_stanze SET ordine = ? WHERE id = ? AND casa = ?', [$n, (int) $room, (int) $house]);
        }
        foreach (array_values($devices) as $n => $device) {
            $room = is_array($device) && isset($device['room']) && in_array((int) $device['room'], $known, true) ? (int) $device['room'] : null;
            casa_query('UPDATE casa_dispositivi SET stanza = ?, ordine = ? WHERE device_id = ? AND casa = ?',
                [$room, $n, is_array($device) ? (string) ($device['id'] ?? '') : '', (int) $house]);
        }
        $db->commit();
    } catch (PDOException $e) {
        $db->rollBack();
        throw $e;
    }
}

// Attempts from unknown devices have no owner yet: only the main account sees them.
function casa_rejected(array $account) {
    $sql = 'SELECT r.device_id AS id, r.t, r.motivo AS reason, r.volte AS count FROM casa_rifiutati r
        LEFT JOIN casa_dispositivi d ON d.device_id = r.device_id LEFT JOIN casa_case c ON c.id = d.casa
        WHERE c.utente = ?' . (casa_is_admin($account) ? ' OR d.device_id IS NULL' : '') . ' ORDER BY r.t DESC';
    return casa_query($sql, [(int) $account['id']])->fetchAll();
}

function casa_query($sql, array $args = []) {
    $statement = casa_db()->prepare($sql);
    $statement->execute($args);
    return $statement;
}

function casa_valid_name($name) {
    return is_string($name) && preg_match('/\A[^\x00-\x1f\x7f]{1,40}\z/u', $name) === 1;
}

function casa_valid_id($id) {
    return is_string($id) && preg_match('/\A[a-z0-9][a-z0-9-]{2,31}\z/', $id) === 1;
}

function casa_note_rejected($id, $reason, $now) {
    $updated = casa_query('UPDATE casa_rifiutati SET t = ?, motivo = ?, volte = volte + 1 WHERE device_id = ?', [$now, $reason, $id]);
    if ($updated->rowCount() === 0) {
        casa_query('INSERT INTO casa_rifiutati (device_id, t, motivo, volte) VALUES (?, ?, ?, 1)', [$id, $now, $reason]);
        $ids = casa_db()->query('SELECT device_id FROM casa_rifiutati ORDER BY t DESC')->fetchAll(PDO::FETCH_COLUMN);
        foreach (array_slice($ids, CASA_MAX_REJECTED) as $old) {
            casa_query('DELETE FROM casa_rifiutati WHERE device_id = ?', [$old]);
        }
    }
}

// Energy arrives as totals since boot, so a lost sample is recovered by the next one.
function casa_energy_delta($total, $previous, $same_boot) {
    if (!$same_boot || $previous === null) {
        return $total;
    }
    return max(0.0, $total - $previous);
}

// $relay: true/false when the device says it, null when unknown; $active: watts above the line's stand-by.
function casa_add_hour($house, $id, $channel, $hour, $imported, $exported, $peak, $watts = null, $relay = null, $active = false) {
    $k = $relay === null ? 0 : 1;
    $r = $relay ? 1 : 0;
    $a = $active ? 1 : 0;
    $updated = casa_query('UPDATE casa_ore SET i = i + ?, e = e + ?, pk = CASE WHEN pk > ? THEN pk ELSE ? END, n = n + 1,
        wmin = CASE WHEN ? IS NULL THEN wmin WHEN wmin IS NULL OR wmin > ? THEN ? ELSE wmin END, nk = nk + ?, nr = nr + ?, na = na + ?
        WHERE device_id = ? AND canale = ? AND ora = ?', [$imported, $exported, $peak, $peak, $watts, $watts, $watts, $k, $r, $a, $id, $channel, $hour]);
    if ($updated->rowCount() === 0) {
        casa_query('INSERT INTO casa_ore (device_id, canale, ora, i, e, pk, n, casa, wmin, nk, nr, na) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)',
            [$id, $channel, $hour, $imported, $exported, max(0.0, $peak), $house, $watts, $k, $r, $a]);
        return true;   // prima riga di quest'ora
    }
    return false;
}

// Soglia sopra cui un carico è «in funzione» (come il bridge): stand-by + max(2 W, metà dello stand-by).
function casa_active_threshold($standby) {
    $s = $standby === null ? 0.0 : (float) $standby;
    return $s + max(2.0, 0.5 * $s);
}

function casa_store_channel(array $device, array $m, $number, array $c, $same_boot, $relay = null) {
    $id = $device['device_id'];
    $previous = casa_query('SELECT ti, te, sb FROM casa_canali WHERE device_id = ? AND canale = ?', [$id, $number])->fetch();
    $name = isset($c['n']) && is_string($c['n']) && $c['n'] !== '' ? substr($c['n'], 0, 24) : 'Linea ' . ($number + 1);
    if (!$previous) {
        // Off by default: a plug on a line already metered upstream must not count twice.
        casa_query('INSERT INTO casa_canali (device_id, canale, nome, nel_totale) VALUES (?, ?, ?, 0)', [$id, $number, $name]);
    }
    $on = !array_key_exists('on', $c) || !empty($c['on']);
    if (!$on) {
        casa_query('UPDATE casa_canali SET nome = ?, acceso = 0, w = NULL, a = NULL WHERE device_id = ? AND canale = ?', [$name, $id, $number]);
        return;
    }
    $total_i = (float) $c['i'];
    $total_e = (float) $c['e'];
    $imported = casa_energy_delta($total_i, $previous ? $previous['ti'] : null, $same_boot);
    $exported = casa_energy_delta($total_e, $previous ? $previous['te'] : null, $same_boot);
    $valid = !array_key_exists('ok', $c) || !empty($c['ok']);
    $watts = $valid ? round((float) $c['w'], 1) : null;
    $amps = isset($c['a']) ? round((float) $c['a'], 2) : null; // Power-only meters send no current.
    $hour = $m['t'] - $m['t'] % 3600;
    $active = $watts !== null && $watts > casa_active_threshold($previous ? $previous['sb'] : null);
    if (casa_add_hour($device['casa'], $id, $number, $hour, $imported, $exported, (float) $watts, $watts, $relay, $active)) {
        casa_refresh_standby($id, $number, $hour);
    }
    casa_query('UPDATE casa_canali SET nome = ?, acceso = 1, w = ?, a = ?, ti = ?, te = ? WHERE device_id = ? AND canale = ?',
        [$name, $watts, $amps, $total_i, $total_e, $id, $number]);
}

// A reading outside what a DHT22 or DS18B20 can measure is a broken probe: it is left out, the energy is kept.
function casa_climate(array $m) {
    $env = isset($m['env']) && is_array($m['env']) ? $m['env'] : [];
    $t = isset($env['t']) && is_numeric($env['t']) && $env['t'] >= -40 && $env['t'] <= 125 ? round((float) $env['t'], 1) : null;
    $h = isset($env['h']) && is_numeric($env['h']) && $env['h'] >= 0 && $env['h'] <= 100 ? round((float) $env['h'], 1) : null;
    return [$t, $h];
}

function casa_add_climate($house, $id, $hour, $t, $h) {
    if ($t === null && $h === null) {
        return;
    }
    $updated = casa_query('UPDATE casa_clima SET tn = tn + ?, ts = ts + ?, tmin = CASE WHEN ? IS NULL OR (tmin IS NOT NULL AND tmin < ?) THEN tmin ELSE ? END,
        tmax = CASE WHEN ? IS NULL OR (tmax IS NOT NULL AND tmax > ?) THEN tmax ELSE ? END, hn = hn + ?, hs = hs + ?,
        hmin = CASE WHEN ? IS NULL OR (hmin IS NOT NULL AND hmin < ?) THEN hmin ELSE ? END, hmax = CASE WHEN ? IS NULL OR (hmax IS NOT NULL AND hmax > ?) THEN hmax ELSE ? END
        WHERE device_id = ? AND ora = ?',
        [$t === null ? 0 : 1, (float) $t, $t, $t, $t, $t, $t, $t, $h === null ? 0 : 1, (float) $h, $h, $h, $h, $h, $h, $h, $id, $hour]);
    if ($updated->rowCount() === 0) {
        casa_query('INSERT INTO casa_clima (device_id, ora, casa, tn, ts, tmin, tmax, hn, hs, hmin, hmax) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [$id, $hour, $house, $t === null ? 0 : 1, (float) $t, $t, $t, $h === null ? 0 : 1, (float) $h, $h, $h]);
    }
}

// $retry: new files online add columns only when the panel is opened; a sample that fails on storage brings
// the database up to date and is stored again, instead of being lost.
function casa_store_sample(array $device, array $m, $retry = true) {
    $same_boot = $device['last_boot'] !== null && abs($device['last_boot'] - $m['boot']) <= CASA_BOOT_TOLERANCE;
    $db = casa_db();
    $db->beginTransaction();
    try {
        // The conditional update also refuses a replay arriving at the same moment.
        list($t, $h) = casa_climate($m);
        $moved = casa_query('UPDATE casa_dispositivi SET last_t = ?, last_boot = ?, v = ?, temp = ?, umid = ? WHERE device_id = ? AND (last_t IS NULL OR last_t < ?)',
            [$m['t'], $m['boot'], isset($m['v']) ? round((float) $m['v'], 1) : null, $t, $h, $device['device_id'], $m['t']]);
        if ($moved->rowCount() === 0) {
            $db->rollBack();
            return [409, 'stale'];
        }
        if (isset($m['fw'])) {
            // Only what the device says about itself: the panel never knows where firmware is hosted.
            $text = function ($k, $max) use ($m) {
                return isset($m[$k]) && is_string($m[$k]) && preg_match('/\A[0-9A-Za-z .+_-]{0,' . $max . '}\z/', $m[$k]) ? $m[$k] : null;
            };
            $int = function ($k) use ($m) { return isset($m[$k]) && is_int($m[$k]) ? $m[$k] : null; };
            casa_query('UPDATE casa_dispositivi SET fw = ?, fw_disp = ?, modello = ?, rssi = ?, acceso_s = ? WHERE device_id = ?',
                [$text('fw', 16), $text('fa', 16) ?: null, $text('md', 32), $int('rs'), $int('up'), $device['device_id']]);
        }
        // Relay state. Casa Lite sends it as "on" of its only line, where the others mean "line in use":
        // for Casa Lite the line stays in use and "on" becomes the relay. The others may send "r" (0 or 1).
        $model = isset($m['md']) && is_string($m['md']) ? $m['md'] : (string) $device['modello'];
        $outs = casa_outputs($m);
        if (stripos($model, 'casa lite') === 0 && count($m['c']) === 1 && array_key_exists('on', $m['c'][0])) {
            if ($outs === null) {
                $outs = empty($m['c'][0]['on']) ? '0' : '1';
            }
            $m['c'][0]['on'] = true;
        }
        $ip = isset($m['ip']) && is_string($m['ip']) && filter_var($m['ip'], FILTER_VALIDATE_IP, FILTER_FLAG_IPV4) ? $m['ip'] : null;
        $cs = isset($m['cs']) && ($m['cs'] === 0 || $m['cs'] === 1 || is_bool($m['cs'])) ? ($m['cs'] ? 1 : 0) : null;
        $ch = isset($m['ch']) && is_int($m['ch']) && $m['ch'] >= 1 && $m['ch'] <= 14 ? $m['ch'] : null;
        $mac = isset($m['mac']) && is_string($m['mac']) && preg_match('/\A[0-9a-f]{12}\z/i', str_replace(':', '', $m['mac']))
            ? strtolower(str_replace(':', '', $m['mac'])) : null;
        casa_query('UPDATE casa_dispositivi SET rele = ?, uscite = ?, ip = ?, cs = ?, wifi_ch = ?, mac = COALESCE(?, mac), tapp = ? WHERE device_id = ?',
            [$outs === null || $outs === '' ? null : (int) $outs[0], $outs, $ip, $cs, $ch, $mac, casa_covers($m), $device['device_id']]);
        if (isset($m['cl'])) {
            casa_query('UPDATE casa_dispositivi SET clima = ? WHERE device_id = ?', [casa_clima_state($m['cl']), $device['device_id']]);
        }
        if (isset($m['cd'])) {
            $cald = casa_cald_state($m['cd']);
            $extra = $cald === null ? null : casa_cald_extra($m, json_decode($cald, true)['ti']);
            casa_query('UPDATE casa_dispositivi SET cald = ?, cald_x = ? WHERE device_id = ?', [$cald, $extra, $device['device_id']]);
            if ($cald !== null) {
                casa_cald_record($device['device_id'], (int) $m['t'], json_decode($cald, true), $extra === null ? null : json_decode($extra, true));
            }
        }
        if (isset($m['vm'])) {
            casa_query('UPDATE casa_dispositivi SET vmc = ? WHERE device_id = ?', [casa_vmc_state($m['vm']), $device['device_id']]);
        }
        foreach ($m['c'] as $number => $c) {
            // Relè della linea: quello con lo stesso numero, o l'unico del dispositivo; null se non lo manda.
            $relay = $outs === null || $outs === '' ? null : $outs[min($number, strlen($outs) - 1)] === '1';
            casa_store_channel($device, $m, $number, $c, $same_boot, $relay);
        }
        casa_add_climate($device['casa'], $device['device_id'], $m['t'] - $m['t'] % 3600, $t, $h);
        $db->commit();
    } catch (PDOException $e) {
        $db->rollBack();
        if ($retry) {
            casa_upgrade();
            return casa_store_sample($device, $m, false);
        }
        return [500, 'storage'];
    }
    return [200, 'ok'];
}

// Covers in "wc": [position, target] in % per shutter (target different = moving), stored as "50,50;0,100".
function casa_covers(array $m) {
    if (!isset($m['wc']) || !is_array($m['wc']) || count($m['wc']) > 2) {
        return null;
    }
    $out = [];
    foreach ($m['wc'] as $c) {
        if (!is_array($c) || count($c) !== 2 || !is_int($c[0]) || !is_int($c[1]) || $c[0] < -1 || $c[0] > 100 || $c[1] < -1 || $c[1] > 100) {
            return null;
        }
        $out[] = $c[0] . ',' . $c[1];
    }
    return implode(';', $out);
}

// Stato del condizionatore del Wemos clima («cl»): solo numeri interi nei loro limiti, altrimenti niente.
// on acceso voluto, ac acceso davvero, m modo (0 auto, 1 freddo, 2 deumidifica, 3 ventola, 4 caldo), g gradi del clima,
// v voluta in decimi, f ventola (0 alta, 1 media, 2 bassa, 3 auto), sw swing, au regolazione con la sonda,
// ist isteresi in decimi, de deumidificatore, ds soglia di umidità, mv filo giallo in mV.
const CASA_CLIMA_FIELDS = ['on' => [0, 1], 'ac' => [0, 1], 'm' => [0, 4], 'g' => [16, 31], 'v' => [100, 320], 'f' => [0, 3],
    'sw' => [0, 1], 'au' => [0, 1], 'ist' => [1, 30], 'de' => [0, 1], 'ds' => [20, 90], 'mv' => [0, 6000]];
// Cronotermostato (firmware 0.0.17 in poi, facoltativi): cr stato (0 sospeso, 1 in fascia, 2 fuori fascia, 3 assenza,
// 4 accensione anticipata), cf minuto del prossimo cambio (-1 nessuno oggi), ct gradi del crono in decimi, cm cambiato a mano.
const CASA_CLIMA_CRONO = ['cr' => [0, 4], 'cf' => [-1, 1440], 'ct' => [0, 320], 'cm' => [0, 1]];
function casa_clima_state($cl) {
    if (!is_array($cl)) {
        return null;
    }
    $out = [];
    foreach (CASA_CLIMA_FIELDS as $k => $r) {
        if (!isset($cl[$k]) || !is_int($cl[$k]) || $cl[$k] < $r[0] || $cl[$k] > $r[1]) {
            return null;
        }
        $out[$k] = $cl[$k];
    }
    if (isset($cl['cr'])) {
        foreach (CASA_CLIMA_CRONO as $k => $r) {
            if (!isset($cl[$k]) || !is_int($cl[$k]) || $cl[$k] < $r[0] || $cl[$k] > $r[1]) {
                return null;
            }
            $out[$k] = $cl[$k];
        }
    }
    return json_encode($out);
}
// Comandi del clima dal pannello: campo => [minimo, massimo] (2 voluta in decimi, 7 soglia di umidità, 8 Luna, 9 gradi del clima,
// 10 cronotermostato attivo/sospeso).
const CASA_CLIMA_CMDS = [0 => [0, 1], 1 => [0, 4], 2 => [100, 320], 3 => [0, 3], 4 => [0, 1], 5 => [0, 1], 6 => [0, 1], 7 => [20, 90], 8 => [1, 1], 9 => [16, 31],
    10 => [0, 1]];

// Stato della caldaia («cd», scheda OpenTherm): interi nei loro limiti, temperature in decimi, -999 = non letta (null).
// ok risponde, fi fiamma, aa acqua calda in uso, gu guasto, po modulazione % (-1 = non la manda), ma mandata, ri ritorno,
// ac acqua calda, mv mandata chiesta; co comanda (0 bridge, 1 scheda), rp ripiego, to termostato acceso, ch termosifoni,
// mn voluta a mano, fa fascia (-1 fuori, -2 senza fasce), st stanza, tg voluta adesso, ec fuori fascia, es esterna.
const CASA_CALD_FIELDS = ['ok' => [0, 1], 'fi' => [0, 1], 'aa' => [0, 1], 'gu' => [0, 1], 'po' => [-1, 100], 'ma' => [-999, 1200],
    'ri' => [-999, 1200], 'ac' => [-999, 1200], 'mv' => [0, 100], 'co' => [0, 1], 'rp' => [0, 1], 'to' => [0, 1], 'ch' => [0, 1],
    'mn' => [0, 1], 'fa' => [-2, 15], 'st' => [-999, 600], 'tg' => [0, 400], 'ec' => [0, 400], 'es' => [-999, 600]];
const CASA_CALD_MISSING = ['ma', 'ri', 'ac', 'st', 'es'];
function casa_cald_state($cd) {
    if (!is_array($cd)) {
        return null;
    }
    $out = [];
    foreach (CASA_CALD_FIELDS as $k => $r) {
        if (!isset($cd[$k]) || !is_int($cd[$k]) || $cd[$k] < $r[0] || $cd[$k] > $r[1]) {
            return null;
        }
        $out[$k] = in_array($k, CASA_CALD_MISSING, true) && $cd[$k] === -999 ? null : $cd[$k];
    }
    $text = function ($k, $max) use ($cd) {
        return isset($cd[$k]) && is_string($cd[$k]) && preg_match('/\A[^\x00-\x1f<>]{0,' . $max . '}\z/u', $cd[$k]) ? $cd[$k] : null;
    };
    foreach (['an' => 5, 'fn' => 60, 'mo' => 100] as $k => $max) {
        if (($out[$k] = $text($k, $max)) === null) {
            return null;
        }
    }
    if ($out['an'] !== '' && !preg_match('/\A\d\d:\d\d\z/', $out['an'])) {
        return null;
    }
    if (!isset($cd['fz']) || !is_string($cd['fz']) || !casa_cald_fasce_ok($cd['fz'])) {
        return null;
    }
    $out['fz'] = $cd['fz'];
    // Dalla 0.0.42 della scheda: sonda esterna e meteo (decimi), guasto OpenTherm (segnalazioni e codice del display).
    // Facoltativi: mancanti o fuori limite = null.
    foreach (CASA_CALD_EXTRA as $k => $r) {
        $out[$k] = isset($cd[$k]) && is_int($cd[$k]) && $cd[$k] >= $r[0] && $cd[$k] <= $r[1] ? $cd[$k] : null;
    }
    // Tipo (facoltativo): 0 caldaia a gas, 1 biomassa, 2 pompa di calore aria-acqua. Cambia solo le parole della scheda.
    $out['ti'] = isset($cd['ti']) && is_int($cd['ti']) && $cd['ti'] >= 0 && $cd['ti'] <= 2 ? $cd['ti'] : 0;
    return json_encode($out);
}

// Dati in più della caldaia a biomassa («bm», con ti 1) e della pompa di calore aria-acqua («pc», con ti 2).
// Come «cd»: chiavi obbligatorie, interi nei loro limiti, temperature in decimi, -999 = non letta (null).
// Fuori regola = oggetto ignorato (la scheda della caldaia resta). I facoltativi mancanti o fuori limite = null.
// bm: fs fase (0 spenta, 1 accensione, 2 stabilizzazione, 3 lavoro, 4 modulazione, 5 spegnimento, 6 pulizia, 7 attesa, 8 blocco),
//     fu fumi, pl pellet % (-1 non noto), pa/pb puffer alto/basso, vf ventilatore fumi % (-1), pu ore alla pulizia (-1);
//     facoltativi hl ore di lavoro, na accensioni, lb livello del combustibile basso (0-1, per chi ha solo un sensore pieno/basso).
// pc: md modo (0 spenta, 1 riscaldamento, 2 raffrescamento, 3 solo acqua calda, 4 automatico), sb sbrinamento,
//     ae aria esterna, cp COP in decimi (-1), wt potenza termica W (-1), hz compressore Hz (-1), rs resistenza integrativa.
const CASA_CALD_BM = ['fs' => [0, 8], 'fu' => [-999, 5000], 'pl' => [-1, 100], 'pa' => [-999, 1200], 'pb' => [-999, 1200],
    'vf' => [-1, 100], 'pu' => [-1, 9999]];
const CASA_CALD_BM_EXTRA = ['hl' => [0, 999999], 'na' => [0, 999999], 'lb' => [0, 1]];
const CASA_CALD_PC = ['md' => [0, 4], 'sb' => [0, 1], 'ae' => [-999, 600], 'cp' => [-1, 150], 'wt' => [-1, 50000], 'hz' => [-1, 200], 'rs' => [0, 1]];
const CASA_CALD_X_MISSING = ['fu', 'pa', 'pb', 'ae'];
function casa_cald_extra(array $m, $ti) {
    $key = [1 => 'bm', 2 => 'pc'][$ti] ?? null;
    if ($key === null || !isset($m[$key]) || !is_array($m[$key])) {
        return null;
    }
    $x = $m[$key];
    $out = [];
    foreach ($key === 'bm' ? CASA_CALD_BM : CASA_CALD_PC as $k => $r) {
        if (!isset($x[$k]) || !is_int($x[$k]) || $x[$k] < $r[0] || $x[$k] > $r[1]) {
            return null;
        }
        $out[$k] = in_array($k, CASA_CALD_X_MISSING, true) && $x[$k] === -999 ? null : $x[$k];
    }
    if ($key === 'bm') {
        foreach (CASA_CALD_BM_EXTRA as $k => $r) {
            $out[$k] = isset($x[$k]) && is_int($x[$k]) && $x[$k] >= $r[0] && $x[$k] <= $r[1] ? $x[$k] : null;
        }
    }
    return json_encode([$key => $out]);
}
// VMC, sola lettura. «vm»: st stato (-1 non noto, 0 spenta, 1 accesa, 2 boost), ve velocità (0 non nota, 1-3),
// temperature in decimi (-999 non nota): ri ripresa dalle stanze, im immissione nelle stanze, ex aria esterna, es espulsione;
// v1 v2 ventilatori in % (-1), bt batteria di integrazione in funzione (-1, 0, 1), pd pompa di calore accesa (-1, 0, 1),
// so soglia della batteria in decimi (-999). Il valore più basso di ogni campo vuol dire «non noto» e diventa null.
const CASA_VMC = ['st' => [-1, 2], 've' => [0, 3], 'ri' => [-999, 600], 'im' => [-999, 600], 'ex' => [-999, 600], 'es' => [-999, 600],
    'v1' => [-1, 100], 'v2' => [-1, 100], 'bt' => [-1, 1], 'pd' => [-1, 1], 'so' => [-999, 600]];
function casa_vmc_state($v) {
    if (!is_array($v) || !isset($v['st']) || !is_int($v['st']) || $v['st'] < -1 || $v['st'] > 2) {
        return null;
    }
    $out = [];
    foreach (CASA_VMC as $k => $r) {
        $ok = isset($v[$k]) && is_int($v[$k]) && $v[$k] >= $r[0] && $v[$k] <= $r[1];
        $out[$k] = $ok && $v[$k] !== $r[0] ? $v[$k] : null;
    }
    return json_encode($out);
}

const CASA_CALD_EXTRA = ['sn' => [-600, 600], 'me' => [-600, 600], 'gf' => [0, 255], 'gk' => [0, 255]];
const CASA_CALD_KEEP = 366 * 86400;   // storico e guasti della caldaia tenuti un anno
// Periodi dello storico della caldaia: [durata, passo dei punti] in secondi.
const CASA_CALD_SPANS = ['48h' => [172800, 300], '7d' => [604800, 1800], '30d' => [2592000, 7200], '1y' => [31622400, 86400]];

// Un punto ogni 5 minuti dallo stato appena arrivato (la scheda manda ogni minuto) e i guasti: inizio, cambio codici, fine.
function casa_cald_record($id, $t, array $c, $x = null) {
    $slot = $t - $t % 300;
    if (!casa_query('SELECT 1 FROM casa_cald_storico WHERE device_id = ? AND t = ?', [$id, $slot])->fetch()) {
        $fl = ($c['ch'] ? 1 : 0) | ($c['ok'] && $c['fi'] ? 2 : 0) | ($c['ok'] && $c['gu'] ? 4 : 0) | ($c['ok'] && $c['aa'] ? 8 : 0)
            | (isset($x['pc']) && $c['ok'] && $x['pc']['sb'] ? 16 : 0);
        // Dati in più: biomassa fumi e puffer alto, pompa di calore aria esterna e COP (-1 = non noto).
        list($x1, $x2) = isset($x['bm']) ? [$x['bm']['fu'], $x['bm']['pa']]
            : (isset($x['pc']) ? [$x['pc']['ae'], $x['pc']['cp'] >= 0 ? $x['pc']['cp'] : null] : [null, null]);
        casa_query('INSERT INTO casa_cald_storico (device_id, t, st, tg, es, sn, me, ma, ri, po, fl, x1, x2) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [$id, $slot, $c['st'], $c['tg'], $c['es'], $c['sn'] ?? null, $c['me'] ?? null, $c['ma'], $c['ri'], $c['po'] >= 0 ? $c['po'] : null, $fl, $x1, $x2]);
        if ($slot % 86400 === 0) {   // una volta al giorno: via quello più vecchio di un anno
            casa_query('DELETE FROM casa_cald_storico WHERE device_id = ? AND t < ?', [$id, $slot - CASA_CALD_KEEP]);
            casa_query('DELETE FROM casa_cald_guasti WHERE device_id = ? AND fine < ?', [$id, $slot - CASA_CALD_KEEP]);
        }
    }
    if (!$c['ok']) {
        return;   // caldaia muta: il guasto in corso resta aperto
    }
    $codes = $c['gu'] ? [(int) ($c['gf'] ?? 0), (int) ($c['gk'] ?? 0)] : null;
    $open = casa_query('SELECT t, gf, gk FROM casa_cald_guasti WHERE device_id = ? AND fine IS NULL ORDER BY t DESC LIMIT 1', [$id])->fetch();
    if ($open && $codes && (int) $open['gf'] === $codes[0] && (int) $open['gk'] === $codes[1]) {
        return;
    }
    if ($open) {
        casa_query('UPDATE casa_cald_guasti SET fine = ? WHERE device_id = ? AND t = ?', [$t, $id, (int) $open['t']]);
    }
    if ($codes && (!$open || (int) $open['t'] !== $t)) {
        casa_query('INSERT INTO casa_cald_guasti (device_id, t, fine, gf, gk) VALUES (?, ?, NULL, ?, ?)', [$id, $t, $codes[0], $codes[1]]);
    }
}

// Storico della caldaia per il pannello: medie per passo (decimi; termosifoni e fiamma in % del passo) e guasti dell'anno.
function casa_cald_storico($id, $span, $now) {
    list($len, $step) = CASA_CALD_SPANS[$span];
    $rows = casa_query("SELECT t - t % $step AS b, AVG(st) AS st, AVG(tg) AS tg, AVG(es) AS es, AVG(sn) AS sn, AVG(me) AS me, AVG(ma) AS ma,
        AVG(CASE WHEN fl & 1 THEN 100 ELSE 0 END) AS ch, AVG(CASE WHEN fl & 2 THEN 100 ELSE 0 END) AS fi,
        AVG(x1) AS x1, AVG(x2) AS x2, AVG(CASE WHEN fl & 16 THEN 100 ELSE 0 END) AS sb
        FROM casa_cald_storico WHERE device_id = ? AND t >= ? GROUP BY t - t % $step ORDER BY b", [$id, $now - $len])->fetchAll();
    $n = function ($v) { return $v === null ? null : (int) round((float) $v); };
    $points = array_map(function ($r) use ($n) {
        return [(int) $r['b'], $n($r['st']), $n($r['tg']), $n($r['es']), $n($r['sn']), $n($r['me']), $n($r['ma']), $n($r['ch']), $n($r['fi']),
            $n($r['x1']), $n($r['x2']), $n($r['sb'])];
    }, $rows);
    $faults = array_map(function ($r) {
        return [(int) $r['t'], $r['fine'] === null ? null : (int) $r['fine'], (int) $r['gf'], (int) $r['gk']];
    }, casa_query('SELECT t, fine, gf, gk FROM casa_cald_guasti WHERE device_id = ? AND (fine IS NULL OR fine >= ?) ORDER BY t DESC LIMIT 30',
        [$id, $now - CASA_CALD_KEEP])->fetchAll());
    return ['span' => $span, 'step' => $step, 'now' => $now, 'punti' => $points, 'guasti' => $faults];
}
// Fasce della caldaia: "giorni,HH:MM,HH:MM,decimi;..." al massimo 16 (giorni 1-127: bit 0 lunedì, 5-30°), "" = nessuna.
// Stessi controlli della scheda (CaldaiaProgramma).
function casa_cald_fasce_ok($f) {
    if (!is_string($f) || strlen($f) > 400) {
        return false;
    }
    if ($f === '') {
        return true;
    }
    $items = explode(';', rtrim($f, ';'));
    if (count($items) > 16) {
        return false;
    }
    foreach ($items as $item) {
        if (!preg_match('/\A(\d{1,3}),(\d{1,2}):(\d{2}),(\d{1,2}):(\d{2}),(\d{2,3})\z/', $item, $x)) {
            return false;
        }
        list(, $g, $h1, $m1, $h2, $m2, $t) = array_map('intval', $x);
        if ($g < 1 || $g > 127 || $h1 > 23 || $h2 > 24 || $m1 > 59 || $m2 > 59 || ($h2 === 24 && $m2 !== 0) || $t < 50 || $t > 300) {
            return false;
        }
    }
    return true;
}
// Comandi della caldaia dal pannello: 1 termosifoni, 2 voluta a mano (decimi, fino al cambio di fascia), 3 torna al programma,
// 4 termostato acceso/spento, 5 temperatura fuori fascia (decimi); solo pompa di calore (ti 2): 6 modo (0-4), 7 acqua calda subito;
// solo biomassa (ti 1): 8 pulizia del braciere.
const CASA_CALD_CMDS = [1 => [0, 1], 2 => [50, 300], 3 => [1, 1], 4 => [0, 1], 5 => [50, 300], 6 => [0, 4], 7 => [1, 1], 8 => [1, 1]];
const CASA_CALD_CMDS_TIPO = [6 => 2, 7 => 2, 8 => 1];

// Outputs the device declares in "r": one 0/1 per relay, or a single 0/1; "" when it has none.
function casa_outputs(array $m) {
    if (!isset($m['r'])) {
        return null;
    }
    $list = is_array($m['r']) ? $m['r'] : [$m['r']];
    if (count($list) > 8 || array_keys($list) !== range(0, count($list) - 1)) {
        return null;
    }
    $out = '';
    foreach ($list as $v) {
        if ($v !== 0 && $v !== 1 && !is_bool($v)) {
            return null;
        }
        $out .= $v ? '1' : '0';
    }
    return $out;
}

function casa_valid_sample($m) {
    if (!is_array($m) || !isset($m['id'], $m['t'], $m['boot'], $m['c'])) {
        return false;
    }
    if (!casa_valid_id($m['id']) || !is_int($m['t']) || !is_int($m['boot']) || (isset($m['v']) && !is_numeric($m['v']))) {
        return false;
    }
    // A probe-only device (a Shelly 1 with the add-on) sends no lines, only its readings.
    if (!is_array($m['c']) || (!$m['c'] && empty($m['env']) && !isset($m['r']) && !isset($m['vm'])) || count($m['c']) > CASA_MAX_CHANNELS || ($m['c'] && array_keys($m['c']) !== range(0, count($m['c']) - 1))) {
        return false;
    }
    foreach ($m['c'] as $c) {
        if (!is_array($c) || !isset($c['w'], $c['i'], $c['e']) || (isset($c['a']) && !is_numeric($c['a']))) {
            return false;
        }
        foreach (['w', 'i', 'e'] as $field) {
            if (!is_numeric($c[$field])) {
                return false;
            }
        }
    }
    return true;
}

function casa_ingest($body, $signature, $now) {
    if (strlen($body) > CASA_MAX_BODY) {
        return [413, 'too large'];
    }
    $m = json_decode($body, true);
    // Firmware ids may carry uppercase hex; the panel stores them in lowercase.
    if (is_array($m) && isset($m['id']) && is_string($m['id'])) {
        $m['id'] = strtolower($m['id']);
    }
    if (!casa_valid_sample($m)) {
        return [400, 'invalid'];
    }
    $id = $m['id'];
    $device = casa_query('SELECT * FROM casa_dispositivi WHERE device_id = ?', [$id])->fetch();
    if ($device && !array_key_exists('sito', $device)) {
        // New files online before anyone opened the panel: upgrade here rather than lose the sample.
        casa_upgrade();
        $device = casa_query('SELECT * FROM casa_dispositivi WHERE device_id = ?', [$id])->fetch();
    }
    if (!$device) {
        casa_note_rejected($id, 'non autorizzato', $now);
        return [403, 'unknown device'];
    }
    if (!hash_equals(hash_hmac('sha256', $body, $device['chiave']), (string) $signature)) {
        casa_note_rejected($id, 'firma non valida', $now);
        return [403, 'bad signature'];
    }
    if (empty($device['attivo'])) {
        casa_note_rejected($id, 'sospeso', $now);
        return [403, 'suspended'];
    }
    if (abs($now - $m['t']) > CASA_MAX_SKEW) {
        return [400, 'clock'];
    }
    $result = casa_store_sample($device, $m);
    if ($result[0] === 200 && strpos($id, CASA_CLOUD_PREFIX) === 0) {
        // The bridge sends this Shelly Cloud device: the site leaves it to the bridge while it keeps sending.
        casa_query('UPDATE casa_dispositivi SET pi_t = ? WHERE device_id = ?', [$now, $id]);
    }
    return $result[0] === 200 ? casa_remote_lines($device, $m, casa_update_command($device, $m, $result, $now), $now) : $result;
}

// A switch asked from the panel and the request to send every few seconds while the panel is open. Only for a
// device that allows commands from the site (cs); signed like the update over the random number just sent.
function casa_remote_lines(array $device, array $m, array $result, $now) {
    if (empty($m['cs']) || !isset($m['n']) || !is_int($m['n'])) {
        return $result;
    }
    $body = $result[1];
    if (!empty($device['cmd']) && (int) $device['cmd_t'] >= $now - CASA_CMD_TTL && preg_match('/\A([wck]?)([0-9]{1,2}):(\d{1,3})\z/', $device['cmd'], $c)
        && ($c[1] === 'c' || $c[1] === 'k' || (strlen($c[2]) === 1 && $c[2] < '8'))) {
        casa_query('UPDATE casa_dispositivi SET cmd = NULL WHERE device_id = ?', [$device['device_id']]);
        // "cmd <uscita> <0|1>" for a relay, "wcm <tapparella> <0-100, 101 = stop>" for a shutter,
        // "clm <campo> <valore>" for the Wemos clima (CASA_CLIMA_CMDS), "cld <campo> <valore>" for the boiler (CASA_CALD_CMDS).
        $word = ['w' => 'wcm', 'c' => 'clm', 'k' => 'cld'][$c[1]] ?? 'cmd';
        $mac = hash_hmac('sha256', $word . '|' . $device['device_id'] . '|' . $c[2] . '|' . $c[3] . '|' . $m['n'], $device['chiave']);
        $body .= "\n$word $c[2] $c[3] $mac";
    }
    // Fasce della caldaia chieste dal pannello: "-" = nessuna fascia.
    if (isset($device['cald_f']) && $device['cald_f'] !== null && (int) $device['cald_ft'] >= $now - CASA_CMD_TTL && casa_cald_fasce_ok($device['cald_f'] === '-' ? '' : $device['cald_f'])) {
        casa_query('UPDATE casa_dispositivi SET cald_f = NULL WHERE device_id = ?', [$device['device_id']]);
        $mac = hash_hmac('sha256', 'clf|' . $device['device_id'] . '|' . $device['cald_f'] . '|' . $m['n'], $device['chiave']);
        $body .= "\nclf " . $device['cald_f'] . " $mac";
    }
    if ((int) $device['veloce_t'] > $now) {
        $body .= "\nfast " . min(CASA_FAST_SECONDS, (int) $device['veloce_t'] - $now);
    }
    return [$result[0], $body];
}

// An install asked from the panel travels in the reply, signed with the device key over the random number the
// device has just sent: a recorded reply cannot be replayed. The device installs only the version it verified
// itself with the Ed25519 signature of its own manifest, and only if it is the one it declared as available.
function casa_update_command(array $device, array $m, array $result, $now) {
    $want = $device['agg'];
    if (empty($want) || (int) $device['agg_t'] < $now - 86400 || !isset($m['fa'], $m['n']) || $m['fa'] !== $want || !is_int($m['n'])) {
        return $result;
    }
    casa_query('UPDATE casa_dispositivi SET agg = NULL WHERE device_id = ?', [$device['device_id']]);
    $mac = hash_hmac('sha256', 'upd|' . $device['device_id'] . '|' . $want . '|' . $m['n'], $device['chiave']);
    return [$result[0], $result[1] . "\nupd " . $want . ' ' . $mac];
}

// Report buckets. Rome local time decides the bucket, so DST days stay correct.
function casa_buckets($kind, $value) {
    if ($kind === 'day') {
        $start = strtotime("$value 00:00:00");
        return [$start, strtotime("$value +1 day 00:00:00"), array_map(function ($h) { return sprintf('%02d', $h); }, range(0, 23)), 'G', 0];
    }
    if ($kind === 'month') {
        $start = strtotime("$value-01 00:00:00");
        return [$start, strtotime("$value-01 +1 month 00:00:00"), array_map('strval', range(1, (int) date('t', $start))), 'j', 1];
    }
    return [strtotime("$value-01-01 00:00:00"), strtotime(($value + 1) . '-01-01 00:00:00'),
        ['Gen', 'Feb', 'Mar', 'Apr', 'Mag', 'Giu', 'Lug', 'Ago', 'Set', 'Ott', 'Nov', 'Dic'], 'n', 1];
}

function casa_report($house, $device, $kind, $value) {
    list($start, $end, $labels, $format, $first) = casa_buckets($kind, $value);
    $sql = 'SELECT o.canale, o.ora, o.i, o.e, o.pk, c.nome FROM casa_ore o
        JOIN casa_canali c ON c.device_id = o.device_id AND c.canale = o.canale WHERE o.casa = ? AND o.ora >= ? AND o.ora < ?';
    $args = [$house, $start, $end];
    if ($device === CASA_TOTAL) {
        $sql .= ' AND c.nel_totale = 1';
    } else {
        $sql .= ' AND o.device_id = ?';
        $args[] = $device;
    }
    $empty = array_fill(0, count($labels), 0.0);
    $series = [];
    $prices = casa_prices($house);
    $uncosted = false;
    foreach (casa_query($sql . ' ORDER BY o.canale', $args)->fetchAll() as $row) {
        $key = $device === CASA_TOTAL ? 0 : (int) $row['canale'];
        if (!isset($series[$key])) {
            $name = $device === CASA_TOTAL ? 'Totale' : $row['nome'];
            $series[$key] = ['index' => $key, 'name' => $name, 'i' => $empty, 'e' => $empty, 'pk' => $empty, 'c' => $empty];
        }
        $slot = (int) date($format, (int) $row['ora']) - $first;
        $series[$key]['i'][$slot] += (float) $row['i'];
        $series[$key]['e'][$slot] += (float) $row['e'];
        $series[$key]['pk'][$slot] = max($series[$key]['pk'][$slot], (float) $row['pk']);
        $price = casa_price_at($prices, (int) $row['ora']);
        if ($price === null) {
            $uncosted = $uncosted || $row['i'] > 0;
        } else {
            $series[$key]['c'][$slot] += $row['i'] / 1000 * $price;
        }
    }
    return ['labels' => $labels, 'series' => array_values($series), 'priced' => (bool) $prices, 'uncosted' => $uncosted,
        'climate' => $device === CASA_TOTAL ? null : casa_climate_report($house, $device, $start, $end, count($labels), $format, $first)];
}

// Average, lowest and highest of each period; null where the probe sent nothing.
function casa_climate_report($house, $device, $start, $end, $slots, $format, $first) {
    $sums = array_fill(0, $slots, ['tn' => 0, 'ts' => 0.0, 'tmin' => null, 'tmax' => null, 'hn' => 0, 'hs' => 0.0, 'hmin' => null, 'hmax' => null]);
    $rows = casa_query('SELECT * FROM casa_clima WHERE casa = ? AND device_id = ? AND ora >= ? AND ora < ?', [$house, $device, $start, $end])->fetchAll();
    if (!$rows) {
        return null;
    }
    foreach ($rows as $row) {
        $s = &$sums[(int) date($format, (int) $row['ora']) - $first];
        foreach (['t', 'h'] as $k) {
            if ((int) $row[$k . 'n'] === 0) {
                continue;
            }
            $s[$k . 'n'] += (int) $row[$k . 'n'];
            $s[$k . 's'] += (float) $row[$k . 's'];
            $s[$k . 'min'] = $s[$k . 'min'] === null ? (float) $row[$k . 'min'] : min($s[$k . 'min'], (float) $row[$k . 'min']);
            $s[$k . 'max'] = $s[$k . 'max'] === null ? (float) $row[$k . 'max'] : max($s[$k . 'max'], (float) $row[$k . 'max']);
        }
        unset($s);
    }
    $out = [];
    foreach (['t', 'h'] as $k) {
        $out[$k] = array_map(function ($s) use ($k) { return $s[$k . 'n'] ? round($s[$k . 's'] / $s[$k . 'n'], 1) : null; }, $sums);
        $out[$k . 'min'] = array_column($sums, $k . 'min');
        $out[$k . 'max'] = array_column($sums, $k . 'max');
    }
    return $out;
}

function casa_sum_report(array $report) {
    $sum = ['i' => 0.0, 'e' => 0.0, 'c' => 0.0];
    foreach ($report['series'] as $series) {
        $sum['i'] += array_sum($series['i']);
        $sum['e'] += array_sum($series['e']);
        $sum['c'] += array_sum($series['c']);
    }
    return $sum;
}

function casa_live($house, $device) {
    $sql = 'SELECT c.device_id, c.canale, c.nome, c.w, c.a, c.nel_totale, d.last_t, d.v, d.temp, d.umid, d.nome AS dispositivo, d.stanza,
        d.rele, d.fw, d.fw_disp, d.uscite, d.ip, d.cs, d.modello, d.rssi, d.acceso_s, d.cmd, d.cmd_t, d.wifi_ch, d.mac, d.tapp FROM casa_canali c
        JOIN casa_dispositivi d ON d.device_id = c.device_id WHERE c.acceso = 1 AND d.attivo = 1 AND d.casa = ?';
    $args = [$house];
    // The total view lists every line: the choice of what to add is made there.
    if ($device !== CASA_TOTAL) {
        $sql .= ' AND c.device_id = ?';
        $args[] = $device;
    }
    $rows = casa_query($sql . ' ORDER BY d.ordine, d.nome, c.canale', $args)->fetchAll();
    // Energy and cost of each line for today and this month, priced hour by hour like the reports.
    $prices = casa_prices($house);
    $day = strtotime(date('Y-m-d'));
    $usage = [];
    foreach (casa_query('SELECT device_id, canale, ora, i FROM casa_ore WHERE casa = ? AND ora >= ?', [$house, strtotime(date('Y-m-01'))])->fetchAll() as $row) {
        $key = $row['device_id'] . ':' . $row['canale'];
        if (!isset($usage[$key])) {
            $usage[$key] = ['today' => ['i' => 0.0, 'c' => 0.0], 'month' => ['i' => 0.0, 'c' => 0.0]];
        }
        $price = casa_price_at($prices, (int) $row['ora']);
        $cost = $price === null ? 0.0 : $row['i'] / 1000 * $price;
        foreach ((int) $row['ora'] >= $day ? ['today', 'month'] : ['month'] as $span) {
            $usage[$key][$span]['i'] += (float) $row['i'];
            $usage[$key][$span]['c'] += $cost;
        }
    }
    $channels = [];
    $last = null;
    $volts = null;
    foreach ($rows as $row) {
        $channels[] = ['index' => (int) $row['canale'], 'name' => $row['nome'], 'device' => $row['dispositivo'],
            'id' => $row['device_id'], 'total' => (bool) $row['nel_totale'], 'room' => $row['stanza'] === null ? null : (int) $row['stanza'],
            'w' => $row['w'] === null ? null : (float) $row['w'], 'a' => $row['a'] === null ? null : (float) $row['a'], 't' => (int) $row['last_t'],
            'temp' => $row['temp'] === null ? null : (float) $row['temp'], 'hum' => $row['umid'] === null ? null : (float) $row['umid']]
            + casa_device_extra($row)
            + ($usage[$row['device_id'] . ':' . $row['canale']] ?? ['today' => ['i' => 0.0, 'c' => 0.0], 'month' => ['i' => 0.0, 'c' => 0.0]]);
        if ($row['last_t'] !== null && ($last === null || $row['last_t'] > $last)) {
            $last = (int) $row['last_t'];
        }
        if ($row['v'] !== null) {
            $volts = (float) $row['v'];
        }
    }
    return ['channels' => $channels, 'rooms' => casa_rooms($house), 't' => $last, 'v' => $volts, 'now' => time(), 'price' => casa_price_at($prices, time()),
        'bridges' => $device === CASA_TOTAL ? casa_house_bridges($house) : [], 'bridgeDash' => casa_bridge_dash($house),
        'sensors' => casa_house_sensors($house, $device),
        'today' => casa_sum_report(casa_report($house, $device, 'day', date('Y-m-d'))),
        'month' => casa_sum_report(casa_report($house, $device, 'month', date('Y-m')))];
}

function casa_is_https() {
    $proto = isset($_SERVER['HTTP_X_FORWARDED_PROTO']) ? $_SERVER['HTTP_X_FORWARDED_PROTO'] : '';
    return (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off') || $proto === 'https';
}

function casa_start_session() {
    // Altervista ignores ini_set for the cookie, so the attributes are set explicitly.
    $path = casa_config()['percorso'];
    if (PHP_VERSION_ID >= 70300) {
        session_set_cookie_params(['lifetime' => 0, 'path' => $path, 'secure' => casa_is_https(), 'httponly' => true, 'samesite' => 'Strict']);
    } else {
        session_set_cookie_params(0, "$path; samesite=Strict", '', casa_is_https(), true);
    }
    session_name('casa_consumi');
    session_start();
    if (empty($_SESSION['csrf'])) {
        $_SESSION['csrf'] = bin2hex(random_bytes(16));
    }
}

function casa_security_headers() {
    header("Content-Security-Policy: default-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'");
    header('X-Content-Type-Options: nosniff');
    header('Referrer-Policy: no-referrer');
    header('Cache-Control: no-store');
}

// ---- Bridge Matter: state every minute, events and alerts ----

const CASA_BRIDGE_PREFIX = 'casabridge-';
const CASA_MAX_STATUS = 49152; // Status and inventory for a Pi with 200 devices (stored in a TEXT column, 64 KB).
const CASA_MAX_OFF = 8;
const CASA_MAX_EVENTS = 100;
const CASA_SILENT_ALERT = 600; // seconds, both for the bridge and for one of its Shelly
const CASA_MAX_DEVICES = 200; // MAX_DEVICES of the Raspberry Pi bridge (200 from Pi 0.6.1).
const CASA_FAST_SECONDS = 120; // quick polling while someone has the bridge (or a device) open in the panel
const CASA_CMD_TTL = 90;        // a switch from the panel not picked up by then is dropped, never run late
const CASA_COMMAND_TTL = 30;   // a command not delivered by then is dropped, never run late
const CASA_MAX_COMMANDS = 4;
const CASA_UPDATE_VALUE = 1000; // command value asking the bridge to update the firmware of that device (Pi 0.2.24)
const CASA_UPDATE_STATES = ['', 'coda', 'corso', 'ok', 'errore', 'annullato'];
const CASA_KEEP_COMMANDS = 50;
// Pi 0.7.6: after the 200 places come 10 air conditioners (200-209) and 10 TVs (210-219).
const CASA_MAX_MATTER = CASA_MAX_DEVICES + 20; // Include every slot in the panel layout.
// Device kinds of the bridge and the values a command may carry (11: air conditioner, on/off only from the site).
const CASA_KIND_RANGES = [1 => [-1, 100], 2 => [0, 1], 3 => [0, 1], 4 => [0, 1], 5 => [0, 1], 6 => [0, 1], 7 => [0, 1], 8 => [0, 100], 11 => [0, 1]];
const CASA_RESETS = [0 => 'motivo sconosciuto', 1 => 'accensione', 2 => 'pin di reset', 3 => 'riavvio software',
    4 => 'errore (panic)', 5 => 'watchdog interrupt', 6 => 'watchdog task', 7 => 'watchdog', 8 => 'risveglio',
    9 => 'calo di tensione', 10 => 'SDIO'];
// Pi 0.7.23: il bridge Raspberry sa perché è ripartito (restart_reason in casa.py): frase intera per la mail
const CASA_PI_RESTARTS = [20 => 'si è riavviato per un aggiornamento', 21 => 'è stato riavviato dalla pagina',
    22 => 'si è riavviato perché hai riavviato il Raspberry dalla pagina', 23 => 'si è riacceso dopo lo spegnimento dalla pagina',
    24 => 'è ripartito dopo una mancanza di corrente', 25 => 'si è riavviato insieme al Raspberry',
    26 => 'si è riavviato', 27 => 'si era bloccato ed è ripartito da solo'];

// Pi 0.7.33: riepilogo «x» per Clima ed Energia (meteo, termostato, elettrodomestici, corrente, Risparmio), mandato
// solo quando cambia; e due comandi che non sono dispositivi: termostato in automatico, programma di Risparmio.
const CASA_MAX_EXTRA = 16384;
const CASA_PI_THERMOSTAT = 900;
const CASA_PI_PLAN = 1000; // 1000 + numero del programma: 0 sospendi, 1 riattiva

function casa_is_bridge($id) {
    return is_string($id) && strpos($id, CASA_BRIDGE_PREFIX) === 0;
}

function casa_valid_status($m) {
    if (!is_array($m) || !isset($m['id']) || !casa_valid_id($m['id']) || !casa_is_bridge($m['id'])) {
        return false;
    }
    foreach (['boot', 'n', 'up', 'ram', 'min', 'rssi', 'reset', 'fab', 'dev'] as $field) {
        if (!isset($m[$field]) || !is_int($m[$field])) {
            return false;
        }
    }
    if (!isset($m['fw']) || !is_string($m['fw']) || strlen($m['fw']) > 16 || (isset($m['err']) && (!is_string($m['err']) || strlen($m['err']) > 160))) {
        return false;
    }
    if (!isset($m['off']) || !is_array($m['off']) || count($m['off']) > CASA_MAX_OFF) {
        return false;
    }
    foreach ($m['off'] as $off) {
        if (!is_array($off) || !isset($off['n'], $off['s']) || !is_string($off['n']) || strlen($off['n']) > 40 || !is_int($off['s'])) {
            return false;
        }
    }
    // Load control: the loads the bridge switched off, and the meter total against its limit.
    if (isset($m['shed']) && (!is_array($m['shed']) || count($m['shed']) > CASA_MAX_MATTER || array_filter($m['shed'], function ($n) { return !is_string($n) || strlen($n) > 40; }))) {
        return false;
    }
    if ((isset($m['tot']) && !is_int($m['tot'])) || (isset($m['lim']) && !is_int($m['lim']))) {
        return false;
    }
    if (isset($m['x']) && (!is_array($m['x']) || strlen(json_encode($m['x'])) > CASA_MAX_EXTRA)) {
        return false;
    }
    if ((isset($m['ack']) && !is_int($m['ack'])) || (isset($m['bad']) && (!is_array($m['bad']) || count($m['bad']) > CASA_MAX_COMMANDS))) {
        return false;
    }
    foreach (isset($m['bad']) ? $m['bad'] : [] as $q) {
        if (!is_int($q)) {
            return false;
        }
    }
    // Device list, sent only when it changed or the site asked: [slot, kind, name, value, reachable, closed, end of the MAC (from 0.4.11),
    // icon, watts or -1, room in the bridge (Pi 0.2.16), tenths of °C and of % or -32768, Wi-Fi dBm or 0 (Pi 0.2.17)].
    if (isset($m['d'])) {
        if (!is_array($m['d']) || count($m['d']) > CASA_MAX_MATTER) {
            return false;
        }
        foreach ($m['d'] as $d) {
            if (!is_array($d) || count($d) < 6 || count($d) > 20
                // Pi 0.7.6: an air conditioner adds "mode,degrees" wanted.
                || (count($d) === 20 && (!is_string($d[19]) || !preg_match('/\A[a-z]{1,12},\d{0,2}\z/', $d[19]))) || (count($d) >= 7 && (!is_string($d[6]) || !preg_match('/^([0-9A-F]{6})?$/', $d[6]))) || !is_int($d[0]) || !is_int($d[1]) || !is_string($d[2]) || strlen($d[2]) > 40
                || !is_int($d[3]) || !is_int($d[4]) || !is_int($d[5])
                || (count($d) >= 8 && (!is_int($d[7]) || $d[7] < 0 || $d[7] > 99))
                || (count($d) >= 9 && (!is_int($d[8]) || $d[8] < -1 || $d[8] > 1000000))
                || (count($d) >= 10 && (!is_string($d[9]) || strlen($d[9]) > 40))
                || (count($d) >= 11 && (!is_int($d[10]) || $d[10] < -32768 || $d[10] > 32767))
                || (count($d) >= 12 && (!is_int($d[11]) || ($d[11] !== -32768 && ($d[11] < 0 || $d[11] > 1000))))
                || (count($d) >= 13 && (!is_int($d[12]) || $d[12] < -127 || $d[12] > 0))
                // Pi 0.2.24: model, firmware, newer firmware or '', weak signal 0-2, update state, channel.
                || (count($d) >= 14 && (!is_string($d[13]) || strlen($d[13]) > 40))
                || (count($d) >= 15 && (!is_string($d[14]) || strlen($d[14]) > 16))
                || (count($d) >= 16 && (!is_string($d[15]) || strlen($d[15]) > 16))
                || (count($d) >= 17 && (!is_int($d[16]) || $d[16] < 0 || $d[16] > 2))
                || (count($d) >= 18 && (!is_string($d[17]) || !in_array($d[17], CASA_UPDATE_STATES, true)))
                || (count($d) >= 19 && (!is_int($d[18]) || $d[18] < 0 || $d[18] > 99))) {
                return false;
            }
        }
    }
    return true;
}

function casa_event($id, $t, $text) {
    casa_query('INSERT INTO casa_eventi (device_id, t, testo) VALUES (?, ?, ?)', [$id, $t, substr($text, 0, 200)]);
    $oldest = casa_query('SELECT t FROM casa_eventi WHERE device_id = ? ORDER BY t DESC LIMIT 1 OFFSET ' . (CASA_MAX_EVENTS - 1), [$id])->fetchColumn();
    if ($oldest !== false) {
        casa_query('DELETE FROM casa_eventi WHERE device_id = ? AND t < ?', [$id, (int) $oldest]);
    }
}

function casa_minutes($seconds) {
    return $seconds < 5400 ? round($seconds / 60) . ' min' : round($seconds / 3600, 1) . ' ore';
}

// Tests read the mail here instead of sending it.
function casa_mail($to, $subject, $text) {
    if (getenv('CASA_TEST_DSN')) {
        $GLOBALS['casa_test_mail'][] = [$to, $subject, $text];
        return true;
    }
    $headers = 'From: Casa <' . casa_config()['mittente'] . ">\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit";
    return mail($to, '=?UTF-8?B?' . base64_encode($subject) . '?=', $text, $headers);
}

function casa_alerts($account) {
    $row = casa_query('SELECT * FROM casa_avvisi WHERE utente = ?', [(int) $account])->fetch();
    if (!$row) {
        $row = ['utente' => (int) $account, 'email' => null, 'token' => bin2hex(random_bytes(16))];
        casa_query('INSERT INTO casa_avvisi (utente, email, token) VALUES (?, NULL, ?)', [$row['utente'], $row['token']]);
    }
    return $row;
}

function casa_set_alert_email($account, $email) {
    $email = trim((string) $email);
    if ($email !== '' && (strlen($email) > 120 || !filter_var($email, FILTER_VALIDATE_EMAIL))) {
        throw new InvalidArgumentException('Indirizzo email non valido');
    }
    casa_alerts($account);
    casa_query('UPDATE casa_avvisi SET email = ? WHERE utente = ?', [$email === '' ? null : $email, (int) $account]);
}

function casa_new_alert_token($account) {
    casa_alerts($account);
    casa_query('UPDATE casa_avvisi SET token = ? WHERE utente = ?', [bin2hex(random_bytes(16)), (int) $account]);
}

// Events are stored for the panel; the same lines go by mail when the account has an address.
function casa_notify(array $device, array $lines, $now) {
    if (!$lines) {
        return;
    }
    foreach ($lines as $line) {
        casa_event($device['device_id'], $now, $line);
    }
    $owner = casa_query('SELECT utente FROM casa_case WHERE id = ?', [(int) $device['casa']])->fetchColumn();
    $email = $owner === false ? false : casa_query('SELECT email FROM casa_avvisi WHERE utente = ?', [(int) $owner])->fetchColumn();
    if ($email) {
        casa_mail($email, "{$device['nome']}: " . $lines[0], implode("\n", $lines) . "\n\n" . date('d/m/Y H:i', $now) . "\n");
    }
}

function casa_status_events(array $m, $previous, $now) {
    $lines = [];
    $old = $previous ? json_decode($previous['dati'], true) : null;
    $alerted = $old && isset($old['avvisati']) ? $old['avvisati'] : [];
    if ($previous && $previous['assente']) {
        $lines[] = 'Il bridge è di nuovo in linea dopo ' . casa_minutes($now - (int) $previous['t']) . '.';
    }
    if ($previous && (int) $previous['boot'] !== $m['boot']) {
        if (array_key_exists($m['reset'], CASA_PI_RESTARTS)) {
            $lines[] = 'Il bridge ' . CASA_PI_RESTARTS[$m['reset']] . " (versione {$m['fw']}).";
        } else {
            $reason = array_key_exists($m['reset'], CASA_RESETS) ? CASA_RESETS[$m['reset']] : 'motivo ' . $m['reset'];
            $lines[] = "Il bridge si è riavviato: $reason (versione {$m['fw']}).";
        }
    }
    if ($old && (int) $old['fab'] !== $m['fab']) {
        $before = (int) $old['fab'];
        if (!$m['fab']) {
            $lines[] = 'Il bridge non è più abbinato: Alexa e Casa non lo vedono. Va abbinato di nuovo.';
        } elseif ($m['fab'] > $before) {
            $lines[] = ($before ? 'Il bridge è stato abbinato a un\'altra app' : 'Il bridge è di nuovo abbinato') . " (app collegate: {$m['fab']}).";
        } else {
            $lines[] = "Un'app non è più abbinata al bridge (app collegate: {$m['fab']}).";
        }
    }
    $silent = [];
    foreach ($m['off'] as $off) {
        $silent[$off['n']] = $off['s'];
        if ($off['s'] >= CASA_SILENT_ALERT && !in_array($off['n'], $alerted, true)) {
            $lines[] = "{$off['n']} non risponde da " . casa_minutes($off['s']);
            $alerted[] = $off['n'];
        }
    }
    foreach ($alerted as $k => $name) {
        if (!isset($silent[$name])) {
            $lines[] = "$name di nuovo raggiungibile";
            unset($alerted[$k]);
        }
    }
    $before = $old && isset($old['shed']) ? $old['shed'] : [];
    $after = isset($m['shed']) ? $m['shed'] : [];
    $total = isset($m['tot'], $m['lim']) ? " (casa a {$m['tot']} W, limite {$m['lim']} W)" : '';
    foreach (array_diff($after, $before) as $name) {
        $lines[] = "Carico staccato: $name$total";
    }
    foreach (array_diff($before, $after) as $name) {
        $lines[] = "Carico riacceso: $name";
    }
    return [$lines, array_values($alerted)];
}

function casa_status_ingest($body, $signature, $now) {
    if (strlen($body) > CASA_MAX_STATUS) {
        return [413, 'too large'];
    }
    $m = json_decode($body, true);
    if (is_array($m) && isset($m['id']) && is_string($m['id'])) {
        $m['id'] = strtolower($m['id']);
    }
    if (!casa_valid_status($m)) {
        return [400, 'invalid'];
    }
    $id = $m['id'];
    $device = casa_query('SELECT * FROM casa_dispositivi WHERE device_id = ?', [$id])->fetch();
    if (!$device) {
        casa_note_rejected($id, 'non autorizzato', $now);
        return [403, 'unknown device'];
    }
    if (!hash_equals(hash_hmac('sha256', $body, $device['chiave']), (string) $signature)) {
        casa_note_rejected($id, 'firma non valida', $now);
        return [403, 'bad signature'];
    }
    if (empty($device['attivo'])) {
        casa_note_rejected($id, 'sospeso', $now);
        return [403, 'suspended'];
    }
    // No clock on the bridge: a random id per boot and a counter stop replayed messages.
    $previous = casa_query('SELECT * FROM casa_bridge WHERE device_id = ?', [$id])->fetch();
    if ($previous && (int) $previous['boot'] === $m['boot'] && $m['n'] <= (int) $previous['n']) {
        return [409, 'replay'];
    }
    list($lines, $alerted) = casa_status_events($m, $previous, $now);
    if (isset($m['d']) && $device['casa'] !== null) {
        casa_matter_follow($id, (int) $device['casa'], $m['d']);
    }
    $old = $previous ? json_decode($previous['dati'], true) : [];
    if (!isset($m['d']) && isset($old['d'])) {
        $m['d'] = $old['d']; // The list travels only when it changes.
    }
    if (!isset($m['x']) && isset($old['x'])) {
        $m['x'] = $old['x']; // Pi 0.7.33: anche il riepilogo
    }
    $m['avvisati'] = $alerted;
    $data = json_encode($m);
    if ($previous) {
        casa_query('UPDATE casa_bridge SET t = ?, boot = ?, n = ?, dati = ?, assente = 0 WHERE device_id = ?', [$now, $m['boot'], $m['n'], $data, $id]);
    } else {
        casa_query('INSERT INTO casa_bridge (device_id, t, boot, n, dati, assente) VALUES (?, ?, ?, ?, ?, 0)', [$id, $now, $m['boot'], $m['n'], $data]);
        casa_event($id, $now, "Primo stato ricevuto, versione {$m['fw']}");
    }
    casa_query('UPDATE casa_dispositivi SET last_t = ? WHERE device_id = ?', [$now, $id]);
    casa_notify($device, $lines, $now);
    return [200, casa_bridge_reply($device, $m, $previous ? (int) $previous['veloce'] : 0, $now)];
}

// The reply carries the waiting commands, signed with the bridge key over its boot and counter:
// a reply cannot be forged on the way, nor replayed later.
function casa_bridge_reply(array $device, array $m, $fast_until, $now) {
    $id = $device['device_id'];
    if (isset($m['ack']) && $m['ack'] > 0) {
        $bad = isset($m['bad']) ? $m['bad'] : [];
        foreach (casa_query("SELECT q FROM casa_comandi WHERE device_id = ? AND stato = 'inviato' AND q <= ?", [$id, $m['ack']])->fetchAll(PDO::FETCH_COLUMN) as $q) {
            casa_query('UPDATE casa_comandi SET stato = ? WHERE q = ?', [in_array((int) $q, $bad, true) ? 'fallito' : 'eseguito', (int) $q]);
        }
    }
    casa_query("UPDATE casa_comandi SET stato = 'scaduto' WHERE device_id = ? AND stato IN ('attesa', 'inviato') AND t < ?", [$id, $now - CASA_COMMAND_TTL]);
    $commands = casa_query("SELECT q, i, v FROM casa_comandi WHERE device_id = ? AND stato = 'attesa' ORDER BY q LIMIT " . CASA_MAX_COMMANDS, [$id])->fetchAll();
    foreach ($commands as $c) {
        casa_query("UPDATE casa_comandi SET stato = 'inviato' WHERE q = ?", [(int) $c['q']]);
    }
    $reply = ['n' => $m['n'], 'f' => $fast_until > $now ? 1 : 0, 'd' => isset($m['d']) ? 0 : 1, 'x' => isset($m['x']) ? 0 : 1,
        'c' => array_map(function ($c) { return [(int) $c['q'], (int) $c['i'], (int) $c['v']]; }, $commands)];
    if (!empty($m['k'])) {
        $reply['k'] = casa_cloud_relay($device); // Pi 0.7.37: asks once a minute which cloud devices to read for the site
    }
    $json = json_encode($reply);
    return hash_hmac('sha256', $m['boot'] . ':' . $json, $device['chiave']) . "\n" . $json;
}

// Pi 0.7.33: riepilogo del bridge della casa più recente, per Clima ed Energia (null se nessun bridge lo manda).
function casa_pi_extra($house, $now) {
    $rows = casa_query('SELECT d.device_id, b.t, b.dati FROM casa_dispositivi d JOIN casa_bridge b ON b.device_id = d.device_id
        WHERE d.casa = ? AND d.attivo = 1 ORDER BY b.t DESC', [(int) $house])->fetchAll();
    foreach ($rows as $r) {
        $m = json_decode($r['dati'], true);
        if (isset($m['x']) && is_array($m['x'])) {
            return ['dev' => $r['device_id'], 't' => (int) $r['t'], 'online' => $now - (int) $r['t'] < 180] + $m['x'];
        }
    }
    return null;
}

// Panel side: a command for one device of the bridge, checked against the list the bridge sent.
function casa_bridge_command(array $device, $slot, $value, $now) {
    $row = casa_query('SELECT dati FROM casa_bridge WHERE device_id = ?', [$device['device_id']])->fetch();
    $state = $row ? json_decode($row['dati'], true) : null;
    $target = null;
    foreach ($state && isset($state['d']) ? $state['d'] : [] as $d) {
        if ($d[0] === (int) $slot) {
            $target = $d;
        }
    }
    // Pi 0.7.33: termostato in automatico e programmi di Risparmio, controllati sul riepilogo mandato dal bridge.
    $x = $state && isset($state['x']) && is_array($state['x']) ? $state['x'] : [];
    $update = $value === CASA_UPDATE_VALUE;
    if ((int) $slot === CASA_PI_THERMOSTAT) {
        if ($value !== 0 || ($x['clima']['mode'] ?? '') !== 'manuale') {
            throw new InvalidArgumentException('Nessun comando a mano da annullare');
        }
        $target = [CASA_PI_THERMOSTAT, 0, 'Termostato in automatico'];
    } elseif ((int) $slot > CASA_PI_PLAN) {
        $target = null;
        foreach ($x['energia']['plans'] ?? [] as $p) {
            if (is_array($p) && ($p['id'] ?? null) === (int) $slot - CASA_PI_PLAN) {
                $target = [(int) $slot, 0, 'Risparmio ' . ($p['name'] ?? '')];
            }
        }
        if (!$target || ($value !== 0 && $value !== 1)) {
            throw new InvalidArgumentException('Programma non trovato');
        }
    } elseif ($update) {
        // Only for a device the bridge reported with a newer firmware.
        if (!$target || count($target) < 16 || $target[15] === '') {
            throw new InvalidArgumentException('Nessun aggiornamento disponibile');
        }
    } elseif (!$target || !array_key_exists($target[1], CASA_KIND_RANGES) || !is_int($value) || $value < CASA_KIND_RANGES[$target[1]][0] || $value > CASA_KIND_RANGES[$target[1]][1]) {
        throw new InvalidArgumentException('Comando non valido');
    }
    $q = (int) casa_db()->query('SELECT COALESCE(MAX(q), 0) + 1 FROM casa_comandi')->fetchColumn();
    casa_query("INSERT INTO casa_comandi (q, device_id, i, v, t, stato) VALUES (?, ?, ?, ?, ?, 'attesa')", [$q, $device['device_id'], $target[0], $value, $now]);
    $old = casa_query('SELECT q FROM casa_comandi WHERE device_id = ? ORDER BY q DESC LIMIT 1 OFFSET ' . (CASA_KEEP_COMMANDS - 1), [$device['device_id']])->fetchColumn();
    if ($old !== false) {
        casa_query('DELETE FROM casa_comandi WHERE device_id = ? AND q < ?', [$device['device_id'], (int) $old]);
    }
    casa_bridge_watch($device['device_id'], $now);
    casa_event($device['device_id'], $now, $update ? "Aggiornamento dal sito: {$target[2]} → {$target[15]}" : "Comando dal sito: {$target[2]} → $value");
    return $q;
}

// A device that takes commands from the site and is also in a bridge of its house (same MAC, same relay or
// shutter): the command goes to the bridge too, which runs it locally within seconds. $kinds: bridge kinds that
// match (relays 2/3/6/7, shutter 1); $value: 0/1 for a relay, 0-100 or -1 (stop) for a shutter.
function casa_bridge_device_cmd(array $row, array $kinds, $ch, $value, $now) {
    $mac = strtolower(str_replace(':', '', (string) $row['mac']));
    if (!preg_match('/\A[0-9a-f]{12}\z/', $mac) || empty($row['casa'])) {
        return false;
    }
    $tail = strtoupper(substr($mac, -6));
    $bridges = casa_query('SELECT d.device_id, b.t, b.dati FROM casa_dispositivi d JOIN casa_bridge b ON b.device_id = d.device_id
        WHERE d.casa = ? AND d.attivo = 1 AND d.device_id LIKE ?', [(int) $row['casa'], CASA_BRIDGE_PREFIX . '%'])->fetchAll();
    foreach ($bridges as $b) {
        if ($b['t'] === null || $now - (int) $b['t'] > 180) {
            continue;   // bridge not online: the device gets it at its next send
        }
        $state = json_decode((string) $b['dati'], true);
        foreach (isset($state['d']) && is_array($state['d']) ? $state['d'] : [] as $x) {
            if (is_array($x) && count($x) > 18 && $x[6] === $tail && (int) $x[18] === (int) $ch && !empty($x[4])
                && in_array($x[1], $kinds, true)) {
                try {
                    casa_bridge_command(['device_id' => $b['device_id']], $x[0], (int) $value, $now);
                    return true;
                } catch (InvalidArgumentException $e) {
                    return false;
                }
            }
        }
    }
    return false;
}

function casa_bridge_watch($id, $now) {
    casa_query('UPDATE casa_bridge SET veloce = ? WHERE device_id = ?', [$now + CASA_FAST_SECONDS, $id]);
}

// Devices with no lines but a probe: they show their readings in the dashboard and in their own view.
function casa_house_sensors($house, $device) {
    $sql = 'SELECT d.device_id, d.nome, d.stanza, d.last_t, d.temp, d.umid, d.rele, d.fw, d.fw_disp, d.uscite, d.ip, d.cs, d.modello, d.rssi,
        d.acceso_s, d.cmd, d.cmd_t, d.wifi_ch, d.mac, d.tapp FROM casa_dispositivi d
        WHERE d.casa = ? AND d.attivo = 1 AND d.last_t IS NOT NULL AND d.device_id NOT LIKE ?
        AND NOT EXISTS (SELECT 1 FROM casa_canali c WHERE c.device_id = d.device_id AND c.acceso = 1)';
    $args = [(int) $house, CASA_BRIDGE_PREFIX . '%'];
    if ($device !== CASA_TOTAL) {
        $sql .= ' AND d.device_id = ?';
        $args[] = $device;
    }
    return array_map(function ($row) {
        return ['id' => $row['device_id'], 'name' => $row['nome'], 'room' => $row['stanza'] === null ? null : (int) $row['stanza'], 't' => (int) $row['last_t'],
            'temp' => $row['temp'] === null ? null : (float) $row['temp'], 'hum' => $row['umid'] === null ? null : (float) $row['umid']]
            + casa_device_extra($row);
    }, casa_query($sql . ' ORDER BY d.ordine, d.nome', $args)->fetchAll());
}

// Relay state and firmware of a device for its tile: the newer signed version only when it differs.
function casa_device_extra(array $row) {
    $new = $row['fw_disp'] !== null && $row['fw_disp'] !== '' && $row['fw_disp'] !== $row['fw'] ? $row['fw_disp'] : null;
    $outs = $row['uscite'] === null || $row['uscite'] === '' ? [] : array_map(function ($c) { return $c === '1'; }, str_split($row['uscite']));
    $pending = !empty($row['cmd']) && (int) $row['cmd_t'] >= time() - CASA_CMD_TTL ? $row['cmd'] : null;
    return ['relay' => $row['rele'] === null ? null : (bool) $row['rele'], 'fw' => $row['fw'], 'fwNew' => $new,
        'outs' => $outs, 'cmd' => (bool) $row['cs'], 'pending' => $pending, 'ip' => $row['ip'], 'model' => $row['modello'],
        'rssi' => $row['rssi'] === null ? null : (int) $row['rssi'], 'up' => $row['acceso_s'] === null ? null : (int) $row['acceso_s'],
        'ch' => $row['wifi_ch'] === null ? null : (int) $row['wifi_ch'], 'mac' => $row['mac'],
        'covers' => $row['tapp'] === null || $row['tapp'] === '' ? [] : array_map(function ($c) { return array_map('intval', explode(',', $c)); }, explode(';', $row['tapp']))];
}

// Whether the devices of the house's bridges are shown in its dashboard (the bridge tile always is).
function casa_bridge_dash($house) {
    $row = casa_query('SELECT bridge_dash FROM casa_case WHERE id = ?', [(int) $house])->fetch();
    return !$row || (bool) $row['bridge_dash'];
}

// The bridges of a house for its dashboard: their last state and their devices, in the order and rooms chosen.
function casa_house_bridges($house) {
    $rows = casa_query('SELECT d.device_id, d.nome, d.stanza, b.t, b.assente, b.dati FROM casa_dispositivi d
        LEFT JOIN casa_bridge b ON b.device_id = d.device_id WHERE d.casa = ? AND d.attivo = 1 AND d.device_id LIKE ?
        ORDER BY d.ordine, d.nome', [(int) $house, CASA_BRIDGE_PREFIX . '%'])->fetchAll();
    return array_map(function ($row) use ($house) {
        $state = $row['dati'] === null ? [] : (json_decode($row['dati'], true) ?: []);
        $list = isset($state['d']) && is_array($state['d']) ? $state['d'] : [];
        $places = [];
        foreach (casa_bridge_layout($row['device_id']) as $n => $item) {
            $places[$item[0]] = [$n, $item[1]];
        }
        $hidden = casa_matter_hidden($house, $row['device_id'], $list);
        $devices = [];
        foreach ($list as $n => $x) {
            if (in_array($x[0], $hidden, true)) {
                continue;
            }
            $devices[] = ['i' => $x[0], 'kind' => $x[1], 'name' => $x[2], 'cur' => $x[3], 'ok' => (bool) $x[4], 'closed' => (bool) ($x[5] ?? 0),
                't' => $x[10] ?? -32768, 'clima' => $x[19] ?? null,
                'room' => $places[$x[0]][1] ?? null, 'order' => isset($places[$x[0]]) ? $places[$x[0]][0] : 1000 + $n];
        }
        usort($devices, function ($a, $b) { return $a['order'] - $b['order']; });
        return ['id' => $row['device_id'], 'name' => $row['nome'], 'room' => $row['stanza'] === null ? null : (int) $row['stanza'],
            't' => $row['t'] === null ? null : (int) $row['t'], 'quiet' => (bool) $row['assente'], 'count' => count($list),
            'off' => isset($state['off']) && is_array($state['off']) ? count($state['off']) : 0, 'devices' => $devices];
    }, $rows);
}

// The arrangement of a bridge's devices: [place, room or null, shown in the dashboard: true, false or null for automatic].
function casa_bridge_layout($id) {
    return array_map(function ($row) {
        return [(int) $row['i'], $row['stanza'] === null ? null : (int) $row['stanza'], $row['nascosto'] === null ? null : !$row['nascosto']];
    }, casa_query('SELECT i, stanza, nascosto FROM casa_matter WHERE device_id = ? ORDER BY ordine', [$id])->fetchAll());
}

// Names of what already sends its own data in the house: a bridge device with one of them would show twice.
function casa_direct_names($house) {
    $names = [];
    foreach (casa_query('SELECT d.device_id AS id, d.nome AS device, c.nome AS line FROM casa_dispositivi d LEFT JOIN casa_canali c ON c.device_id = d.device_id
        WHERE d.casa = ? AND d.attivo = 1 AND d.device_id NOT LIKE ?', [(int) $house, CASA_BRIDGE_PREFIX . '%'])->fetchAll() as $row) {
        // Shelly ids end with the last six digits of the MAC, which the bridge sends too.
        if (preg_match('/-([0-9a-f]{6})$/i', $row['id'], $m)) {
            $names['mac:' . strtoupper($m[1])] = true;
        }
        foreach ([$row['device'], $row['line']] as $name) {
            if ($name !== null) {
                $names[casa_name_key($name)] = true;
            }
        }
    }
    return $names;
}

function casa_name_key($name) {
    $name = trim((string) $name);
    return preg_replace('/\s+/u', ' ', function_exists('mb_strtolower') ? mb_strtolower($name, 'UTF-8') : strtolower($name));
}

// Places of the bridge left out of the dashboard: the choice made in Ordina, else hidden when a direct device has the same name.
function casa_matter_hidden($house, $id, array $list) {
    $names = casa_direct_names($house);
    $chosen = [];
    foreach (casa_bridge_layout($id) as $item) {
        $chosen[$item[0]] = $item[2];
    }
    $hidden = [];
    foreach ($list as $x) {
        $shown = $chosen[$x[0]] ?? null;
        // By MAC only relays and covers: inputs, contacts and sensors of the same Shelly are not on its own tile.
        $same = isset($names[casa_name_key($x[2])]) || (!empty($x[6]) && in_array($x[1], [1, 2, 3], true) && isset($names['mac:' . $x[6]]));
        if ($shown === null ? $same : !$shown) {
            $hidden[] = $x[0];
        }
    }
    return $hidden;
}

// Replaces it whole; rooms outside the bridge's house are dropped, so a forged list cannot reach another house.
function casa_set_bridge_layout(array $bridge, array $items) {
    $known = array_column(casa_rooms((int) $bridge['casa']), 'id');
    $state = casa_query('SELECT dati FROM casa_bridge WHERE device_id = ?', [$bridge['device_id']])->fetchColumn();
    $state = $state === false ? [] : (json_decode($state, true) ?: []);
    $who = [];
    foreach (isset($state['d']) && is_array($state['d']) ? $state['d'] : [] as $x) {
        $who[$x[0]] = casa_matter_who($x);
    }
    $db = casa_db();
    $db->beginTransaction();
    try {
        casa_query('DELETE FROM casa_matter WHERE device_id = ?', [$bridge['device_id']]);
        $seen = [];
        foreach (array_values(array_slice($items, 0, CASA_MAX_MATTER)) as $n => $item) {
            $i = is_array($item) && isset($item[0]) && is_int($item[0]) ? $item[0] : -1;
            if ($i < 0 || $i >= CASA_MAX_MATTER || isset($seen[$i])) {
                continue;
            }
            $seen[$i] = true;
            $room = isset($item[1]) && is_int($item[1]) && in_array($item[1], $known, true) ? $item[1] : null;
            $hidden = isset($item[2]) && is_bool($item[2]) ? (int) !$item[2] : null;
            casa_query('INSERT INTO casa_matter (device_id, i, stanza, ordine, nascosto, chi) VALUES (?, ?, ?, ?, ?, ?)',
                [$bridge['device_id'], $i, $room, $n, $hidden, $who[$i] ?? null]);
        }
        $db->commit();
    } catch (PDOException $e) {
        $db->rollBack();
        throw $e;
    }
}

// Chi sta a un posto del bridge: «fine del MAC/canale|tipo:nome» (il MAC manca per Shelly cloud, sonde, somme).
function casa_matter_who(array $x) {
    $mac = isset($x[6]) && $x[6] !== '' ? $x[6] . '/' . ($x[18] ?? 0) : '';
    return substr($mac . '|' . $x[1] . ':' . strtolower(trim($x[2])), 0, 64);
}

// Stesso dispositivo: con il MAC da tutte e due le parti conta il MAC (rinominato resta lui), altrimenti tipo e nome.
function casa_matter_same($a, $b) {
    list($mac_a, $name_a) = explode('|', $a, 2) + [1 => ''];
    list($mac_b, $name_b) = explode('|', $b, 2) + [1 => ''];
    return $mac_a !== '' && $mac_b !== '' ? $mac_a === $mac_b : $name_a === $name_b;
}

// Un posto del bridge passato a un altro dispositivo non tiene stanza e «mostra/nascondi» di quello di prima:
// prende la stanza del sito con lo stesso nome della stanza nel bridge, se c'è, altrimenti nessuna.
function casa_matter_follow($id, $house, array $list) {
    $rows = [];
    foreach (casa_query('SELECT i, chi FROM casa_matter WHERE device_id = ?', [$id])->fetchAll() as $r) {
        $rows[(int) $r['i']] = $r['chi'];
    }
    $rooms = null;
    foreach ($list as $x) {
        if (!array_key_exists($x[0], $rows) || $rows[$x[0]] === casa_matter_who($x)) {
            continue;
        }
        // posto ordinato prima di questa versione, o stesso dispositivo con MAC o nome nuovi: si aggiorna chi c'è
        if ($rows[$x[0]] === null || casa_matter_same($rows[$x[0]], casa_matter_who($x))) {
            casa_query('UPDATE casa_matter SET chi = ? WHERE device_id = ? AND i = ?', [casa_matter_who($x), $id, $x[0]]);
            continue;
        }
        if ($rooms === null) {
            $rooms = [];
            foreach (casa_rooms($house) as $room) {
                $rooms[strtolower(trim($room['name']))] = $room['id'];
            }
        }
        casa_query('UPDATE casa_matter SET chi = ?, stanza = ?, nascosto = NULL WHERE device_id = ? AND i = ?',
            [casa_matter_who($x), $rooms[strtolower(trim($x[9] ?? ''))] ?? null, $id, $x[0]]);
    }
}

// Called from outside every few minutes: only a check from outside notices a bridge that went quiet.
function casa_status_check($token, $now) {
    if (!is_string($token) || !preg_match('/\A[0-9a-f]{32}\z/', $token)) {
        return [403, 'token'];
    }
    $owner = casa_query('SELECT utente FROM casa_avvisi WHERE token = ?', [$token])->fetchColumn();
    if ($owner === false) {
        return [403, 'token'];
    }
    $quiet = casa_query('SELECT d.*, b.t AS seen FROM casa_bridge b JOIN casa_dispositivi d ON d.device_id = b.device_id
        JOIN casa_case c ON c.id = d.casa WHERE c.utente = ? AND d.attivo = 1 AND b.assente = 0 AND b.t < ?',
        [(int) $owner, $now - CASA_SILENT_ALERT])->fetchAll();
    foreach ($quiet as $device) {
        casa_query('UPDATE casa_bridge SET assente = 1 WHERE device_id = ?', [$device['device_id']]);
        casa_notify($device, ['Nessuna notizia da ' . casa_minutes($now - (int) $device['seen']) . ', ultima alle ' . date('H:i', (int) $device['seen'])], $now);
    }
    // Once a day: the energy check of the account's houses (night floor, loads far above their average).
    $energy = casa_energy_check((int) $owner, $now);
    // With the panel closed, this call is what keeps reading the Shelly Cloud devices the site reads itself.
    try {
        foreach (casa_houses((int) $owner) as $house) {
            casa_cloud_poll($house['id'], $now, CASA_CLOUD_CRON);
        }
    } catch (PDOException $e) {
        // Cloud table not created yet: the panel creates it when opened.
    }
    return [200, 'ok ' . count($quiet) . ($energy ? " energia $energy" : '')];
}

function casa_status($id, $now) {
    $row = casa_query('SELECT * FROM casa_bridge WHERE device_id = ?', [$id])->fetch();
    $events = casa_query('SELECT t, testo FROM casa_eventi WHERE device_id = ? ORDER BY t DESC LIMIT ' . CASA_MAX_EVENTS, [$id])->fetchAll();
    $commands = casa_query('SELECT q, i, v, t, stato FROM casa_comandi WHERE device_id = ? ORDER BY q DESC LIMIT 10', [$id])->fetchAll();
    return ['now' => $now, 't' => $row ? (int) $row['t'] : null, 'quiet' => $row ? (bool) $row['assente'] : false,
        'state' => $row ? json_decode($row['dati'], true) : null,
        'commands' => array_map(function ($c) { return ['q' => (int) $c['q'], 'i' => (int) $c['i'], 'v' => (int) $c['v'], 't' => (int) $c['t'], 'state' => $c['stato']]; }, $commands),
        'events' => array_map(function ($e) { return ['t' => (int) $e['t'], 'text' => $e['testo']]; }, $events),
        'layout' => casa_bridge_layout($id)];
}

// ---- Shelly Cloud read and switched by the site itself, without a bridge ----
// API: POST https://<server>/v2/devices/api/get?auth_key=… {"ids":[…≤10],"select":["status"]}, POST /v2/devices/api/set/switch
// {"id","channel","on"}, list of the account's devices with v1 /interface/device/get_all_lists. At most one request a second.
// A device is "cloud-<id>": the same id the bridge uses, so the two never make two devices. While the bridge sends it
// (pi_t) the site does not read it; after 3 minutes of silence the site reads and switches it itself.

const CASA_CLOUD_PREFIX = 'cloud-';
const CASA_CLOUD_PI_QUIET = 180;  // the bridge sends every minute
const CASA_CLOUD_PANEL = 7;       // panel open: one read every 7 s at most (the panel asks every 8 s)
const CASA_CLOUD_CRON = 50;       // check from outside every minute
const CASA_CLOUD_RELAY = 40;      // cloud devices a bridge reads for the site (its reply stays under 8 KB)
const CASA_CLOUD_RETRY = 300;     // cloud unreachable: the next read waits 5 minutes
const CASA_CLOUD_SPACING = 1.1;   // seconds between two requests to Shelly Cloud
const CASA_CLOUD_MAX = 60;        // devices of an account kept in the list
const CASA_CLOUD_SERVER = '/\Ashelly-[0-9]{1,4}-[a-z]{2,4}\.shelly\.cloud\z/';
const CASA_CLOUD_KEY = '/\A[A-Za-z0-9+\/=_-]{20,300}\z/';
const CASA_CLOUD_ID = '/\A[0-9a-f]{6,16}\z/';
const CASA_CLOUD_MODELS = ['SHEM' => 'Shelly EM', 'SHEM-3' => 'Shelly 3EM', 'SHSW-1' => 'Shelly 1', 'SHSW-PM' => 'Shelly 1PM',
    'SHSW-L' => 'Shelly 1L', 'SHSW-25' => 'Shelly 2.5', 'SHSW-21' => 'Shelly 2', 'SHPLG-S' => 'Shelly Plug S', 'SHPLG-1' => 'Shelly Plug',
    'SHPLG2-1' => 'Shelly Plug', 'SHPLG-U1' => 'Shelly Plug US', 'SHIX3-1' => 'Shelly i3', 'SHDM-1' => 'Shelly Dimmer', 'SHDM-2' => 'Shelly Dimmer 2',
    'SNSW-001X16EU' => 'Shelly Plus 1', 'SNSW-001P16EU' => 'Shelly Plus 1PM', 'SNSW-002P16EU' => 'Shelly Plus 2PM', 'SNSW-102P16EU' => 'Shelly Plus 2PM',
    'SNPL-00112EU' => 'Shelly Plus Plug S', 'SNPL-00116US' => 'Shelly Plus Plug US', 'SPEM-003CEBEU' => 'Shelly Pro 3EM', 'SPEM-002CEBEU50' => 'Shelly Pro EM-50',
    'S3SW-001X16EU' => 'Shelly 1 Gen3', 'S3SW-001P16EU' => 'Shelly 1PM Gen3', 'S3EM-002CXCEU' => 'Shelly EM Gen3', 'S3PL-00112EU' => 'Shelly Plug S Gen3'];

function casa_cloud_config($house) {
    $row = casa_query('SELECT * FROM casa_cloud WHERE casa = ?', [(int) $house])->fetch();
    return $row && $row['chiave'] !== '' && $row['server'] !== '' ? $row : null;
}

function casa_cloud_model($type) {
    $type = is_string($type) ? $type : '';
    return CASA_CLOUD_MODELS[$type] ?? ($type === '' ? 'Shelly' : $type);
}

// Waits for this house's turn: two panels and the cron never ask the cloud in the same second.
function casa_cloud_slot($house) {
    for ($n = 0; $n < 40; $n++) {
        $now = microtime(true);
        if (casa_query('UPDATE casa_cloud SET prossima = ? WHERE casa = ? AND prossima <= ?', [$now + CASA_CLOUD_SPACING, (int) $house, $now])->rowCount() > 0) {
            return;
        }
        $next = (float) casa_query('SELECT prossima FROM casa_cloud WHERE casa = ?', [(int) $house])->fetchColumn();
        usleep((int) (min(1.2, max(0.05, $next - $now)) * 1000000));
    }
    throw new RuntimeException('Shelly Cloud: troppe richieste insieme, riprova');
}

// One HTTPS POST: [HTTP code or 0 when unreachable, body]. Tests answer in place of the cloud. The URL holds the key:
// it is never logged nor returned.
function casa_cloud_http($url, $body, $type) {
    if (isset($GLOBALS['casa_test_cloud'])) {
        return call_user_func($GLOBALS['casa_test_cloud'], $url, $body);
    }
    $ponte = casa_cloud_ponte();
    if (!$ponte) {
        return casa_http_post($url, $body, ["Content-Type: $type"], 8);
    }
    // Through the bridge on another hosting (Altervista cannot reach Shelly since 04/12/2026): the key travels in the
    // signed POST body, never in the bridge's URL.
    $env = json_encode(['u' => $url, 'b' => $body, 'ty' => $type, 't' => time()]);
    list($code, $raw) = casa_http_post($ponte['url'], $env,
        ['Content-Type: application/json', 'X-Ponte-Sig: ' . hash_hmac('sha256', $env, $ponte['segreto'])], 20);
    $r = $code === 200 ? json_decode($raw, true) : null;
    if (!is_array($r) || !isset($r['c']) || !is_int($r['c'])) {
        return [0, 'ponte ' . ($code ? "HTTP $code" : $raw)];
    }
    return $r['c'] === 0 ? [0, 'via ponte: ' . (string) ($r['e'] ?? '')] : [$r['c'], (string) ($r['b'] ?? '')];
}

// The bridge from ponte.php next to this file (never in the repository): ['url' => https://…, 'segreto' => 64 hex].
function casa_cloud_ponte() {
    $file = __DIR__ . '/ponte.php';
    $p = $GLOBALS['casa_test_ponte'] ?? (is_file($file) ? include $file : null);
    return is_array($p) && isset($p['url'], $p['segreto']) && strpos((string) $p['url'], 'https://') === 0
        && preg_match('/\A[0-9a-f]{64}\z/', (string) $p['segreto']) ? $p : null;
}

// One HTTPS POST: [HTTP code, body] or [0, reason] when unreachable (the reason never holds the query string).
function casa_http_post($url, $body, array $headers, $timeout) {
    if (isset($GLOBALS['casa_test_post'])) {
        return call_user_func($GLOBALS['casa_test_post'], $url, $body, $headers);
    }
    if (function_exists('curl_init')) {
        $c = curl_init($url);
        curl_setopt_array($c, [CURLOPT_POST => true, CURLOPT_POSTFIELDS => $body, CURLOPT_HTTPHEADER => $headers,
            CURLOPT_RETURNTRANSFER => true, CURLOPT_CONNECTTIMEOUT => 5, CURLOPT_TIMEOUT => $timeout, CURLOPT_FOLLOWLOCATION => false]);
        $raw = curl_exec($c);
        $code = (int) curl_getinfo($c, CURLINFO_HTTP_CODE);
        $why = $raw === false ? curl_error($c) : '';
        curl_close($c);
        return $raw === false ? [0, $why] : [$code, (string) $raw];
    }
    $context = stream_context_create(['http' => ['method' => 'POST', 'header' => implode("\r\n", $headers) . "\r\n", 'content' => $body,
        'timeout' => $timeout, 'ignore_errors' => true, 'follow_location' => 0]]);
    $raw = @file_get_contents($url, false, $context);
    $code = isset($http_response_header[0]) && preg_match('/\s(\d{3})\s?/', $http_response_header[0], $m) ? (int) $m[1] : 0;
    return $raw === false ? [0, ''] : [$code, (string) $raw];
}

// Errors are RuntimeException with the message for the panel; code 401 for a refused key, 1 when unreachable.
function casa_cloud_request($house, array $cfg, $path, array $payload, $form = false) {
    casa_cloud_slot($house);
    $url = 'https://' . $cfg['server'] . $path;
    if ($form) {
        list($body, $type) = [http_build_query($payload + ['auth_key' => $cfg['chiave']]), 'application/x-www-form-urlencoded'];
    } else {
        list($url, $body, $type) = [$url . '?auth_key=' . rawurlencode($cfg['chiave']), json_encode($payload), 'application/json'];
    }
    list($code, $raw) = casa_cloud_http($url, $body, $type);
    if ($code === 0) {
        $why = trim(explode('?', (string) $raw, 2)[0]);
        throw new RuntimeException('Shelly Cloud non raggiungibile' . ($why !== '' ? " ($why)" : ''), 1);
    }
    if ($code !== 200) {
        $text = [401 => 'chiave non valida (cambiata la password Shelly?)', 429 => 'troppe richieste'][$code] ?? "HTTP $code";
        throw new RuntimeException('Shelly Cloud: ' . (strpos($raw, 'DEVICE_OFFLINE') !== false ? 'dispositivo non in linea' : $text), $code);
    }
    $data = trim($raw) === '' ? null : json_decode($raw, true);
    if (trim($raw) !== '' && !is_array($data)) {
        throw new RuntimeException('Shelly Cloud: risposta non valida');
    }
    return $data;
}

function casa_cloud_note($house, $error, $now) {
    casa_query('UPDATE casa_cloud SET errore = ?, ok_t = CASE WHEN ? = 1 THEN ? ELSE ok_t END WHERE casa = ?',
        [$error === '' ? null : substr($error, 0, 120), $error === '' ? 1 : 0, $now, (int) $house]);
}

// Current state of up to 10 devices.
function casa_cloud_get($house, array $cfg, array $ids) {
    $data = casa_cloud_request($house, $cfg, '/v2/devices/api/get', ['ids' => array_values($ids), 'select' => ['status']]);
    if (!is_array($data) || ($data && array_keys($data) !== range(0, count($data) - 1))) {
        throw new RuntimeException('Shelly Cloud: risposta non valida');
    }
    return array_filter($data, 'is_array');
}

// The account's devices with name, model and whether they are online, kept in the house's row.
function casa_cloud_refresh_list($house, array $cfg, $now) {
    $data = casa_cloud_request($house, $cfg, '/interface/device/get_all_lists', [], true);
    if (!is_array($data) || empty($data['isok']) || !isset($data['data']['devices']) || !is_array($data['data']['devices'])) {
        $errors = is_array($data) && isset($data['errors']) ? strtolower(json_encode($data['errors'])) : '';
        if (strpos($errors, 'auth') !== false) {
            throw new RuntimeException('Shelly Cloud: chiave non valida (cambiata la password Shelly?)', 401);
        }
        throw new RuntimeException('Shelly Cloud: elenco dei dispositivi non disponibile');
    }
    $list = [];
    foreach ($data['data']['devices'] as $key => $d) {
        $cid = strtolower(is_array($d) && isset($d['id']) && is_string($d['id']) ? $d['id'] : (string) $key);
        if (!preg_match(CASA_CLOUD_ID, $cid) || isset($list[$cid])) {
            continue; // channels of a multi-relay device come as id_1: the device is listed once
        }
        $name = is_array($d) && isset($d['name']) && is_string($d['name']) ? trim(preg_replace('/[\x00-\x1f\x7f]/', '', $d['name'])) : '';
        $name = function_exists('mb_substr') ? mb_substr($name, 0, 40, 'UTF-8') : substr($name, 0, 40);
        $type = is_array($d) && isset($d['type']) && is_string($d['type']) ? preg_replace('/[^0-9A-Za-z_-]/', '', substr($d['type'], 0, 24)) : '';
        $list[$cid] = ['id' => $cid, 'name' => $name === '' ? $cid : $name, 'type' => $type, 'online' => null];
        if (count($list) >= CASA_CLOUD_MAX) {
            break;
        }
    }
    foreach (array_chunk(array_keys($list), 10) as $chunk) {
        foreach (casa_cloud_get($house, $cfg, $chunk) as $e) {
            $cid = isset($e['id']) && is_string($e['id']) ? strtolower($e['id']) : '';
            if (isset($list[$cid])) {
                $list[$cid]['online'] = !empty($e['online']);
                if ($list[$cid]['type'] === '' && isset($e['type']) && is_string($e['type'])) {
                    $list[$cid]['type'] = preg_replace('/[^0-9A-Za-z_-]/', '', substr($e['type'], 0, 24));
                }
            }
        }
    }
    casa_query('UPDATE casa_cloud SET lista = ?, lista_t = ? WHERE casa = ?', [json_encode(array_values($list)), $now, (int) $house]);
    return array_values($list);
}

// The cloud state as a Casa sample, like the bridge sends it (site_report in shelly_cloud.py): totals in Wh, fixed boot,
// relays in "r", commands allowed. Gen1 1PM/Plug count in watt-minutes. Null when offline or with nothing to show.
function casa_cloud_sample($id, array $e, $now) {
    if (empty($e['online']) || !isset($e['status']) || !is_array($e['status'])) {
        return null;
    }
    $s = $e['status'];
    $num = function ($v) { return is_int($v) || is_float($v) ? $v : null; };
    $part = function ($k) use ($s) { return isset($s[$k]) && is_array($s[$k]) ? $s[$k] : null; };
    $relays = $meters = [];
    $fw = '';
    if (isset($s['relays']) || isset($s['emeters']) || isset($s['meters'])) {  // first generation
        foreach (array_slice((array) ($s['relays'] ?? []), 0, 4) as $r) {
            $relays[] = is_array($r) && isset($r['ison']) && is_bool($r['ison']) ? $r['ison'] : null;
        }
        $em = is_array($s['emeters'] ?? null) && $s['emeters'];
        foreach (array_slice((array) ($em ? $s['emeters'] : ($s['meters'] ?? [])), 0, 4) as $x) {
            $x = is_array($x) ? $x : [];
            $total = $num($x['total'] ?? null);
            $meters[] = ['n' => $em ? 'Pinza' : 'Linea', 'w' => $num($x['power'] ?? null), 'i' => $total === null ? null : ($em ? $total : $total / 60),
                'e' => $em ? $num($x['total_returned'] ?? null) : 0, 'v' => $em ? $num($x['voltage'] ?? null) : null,
                'ok' => ($x['is_valid'] ?? true) !== false && $num($x['power'] ?? null) !== null];
        }
        $wifi = $part('wifi_sta');
        $update = $part('update');
        $fw = $update && isset($update['old_version']) && is_string($update['old_version']) ? substr(strrchr('/' . $update['old_version'], '/'), 1) : '';
    } else {                                                                     // second generation and later
        for ($n = 0; $n < 4; $n++) {
            $sw = $part("switch:$n");
            if ($sw === null) {
                continue;
            }
            $relays[] = isset($sw['output']) && is_bool($sw['output']) ? $sw['output'] : null;
            if ($num($sw['apower'] ?? null) !== null && isset($sw['aenergy']['total'])) {
                $meters[] = ['n' => 'Linea', 'w' => $num($sw['apower']), 'i' => $num($sw['aenergy']['total']),
                    'e' => $num($sw['ret_aenergy']['total'] ?? null) ?? 0, 'v' => $num($sw['voltage'] ?? null), 'ok' => true];
            }
        }
        for ($n = 0; $n < 4; $n++) {
            $em = $part("em1:$n");
            $data = $part("em1data:$n") ?: [];
            if ($em !== null) {
                $meters[] = ['n' => 'Pinza', 'w' => $num($em['act_power'] ?? null), 'i' => $num($data['total_act_energy'] ?? null),
                    'e' => $num($data['total_act_ret_energy'] ?? null), 'v' => $num($em['voltage'] ?? null), 'ok' => $num($em['act_power'] ?? null) !== null];
            }
        }
        $em = $part('em:0');
        $data = $part('emdata:0') ?: [];
        if ($em !== null) {
            foreach (['a', 'b', 'c'] as $p) {
                $meters[] = ['n' => 'Fase', 'w' => $num($em["{$p}_act_power"] ?? null), 'i' => $num($data["{$p}_total_act_energy"] ?? null),
                    'e' => $num($data["{$p}_total_act_ret_energy"] ?? null), 'v' => $num($em["{$p}_voltage"] ?? null), 'ok' => $num($em["{$p}_act_power"] ?? null) !== null];
            }
        }
        $wifi = $part('wifi');
    }
    $outs = [];
    foreach ($relays as $on) {
        if ($on === null) {
            break; // relays are switched by position: stop at the first one the cloud does not report
        }
        $outs[] = $on ? 1 : 0;
    }
    $lines = [];
    $volts = null;
    foreach ($meters as $k => $x) {
        if ($x['i'] === null) {
            continue;
        }
        $lines[] = ['n' => $x['n'] . ' ' . ($k + 1), 'on' => true, 'ok' => (bool) $x['ok'], 'w' => round((float) ($x['w'] ?? 0), 1),
            'i' => round((float) $x['i'], 3), 'e' => round((float) ($x['e'] ?? 0), 3)];
        $volts = $volts ?: ($x['v'] ? (float) $x['v'] : null);
    }
    if (!$lines && !$outs) {
        return null;
    }
    $type = isset($e['type']) && is_string($e['type']) ? preg_replace('/[^0-9A-Za-z_-]/', '', $e['type']) : '';
    $m = ['id' => $id, 't' => $now, 'boot' => 1, 'c' => array_slice($lines, 0, CASA_MAX_CHANNELS), 'cs' => 1,
        'md' => substr(trim('Cloud ' . $type), 0, 32), 'fw' => preg_match('/\A[0-9A-Za-z.+_-]{1,16}\z/', $fw) ? $fw : 'cloud'];
    if ($outs) {
        $m['r'] = $outs;
    }
    if ($volts) {
        $m['v'] = round($volts, 1);
    }
    if ($wifi && isset($wifi['rssi']) && is_int($wifi['rssi'])) {
        $m['rs'] = $wifi['rssi'];
    }
    return $m;
}

// The Shelly Cloud devices the site reads itself in the bridge owner's houses, with their keys: the bridge (at home)
// reads them too and sends them signed like its own cloud devices, so they keep coming when Altervista cannot reach
// Shelly Cloud. The keys travel only in the bridge's signed HTTPS reply.
function casa_cloud_relay(array $bridge) {
    $rows = casa_query('SELECT d.device_id, d.chiave FROM casa_dispositivi d JOIN casa_case c ON c.id = d.casa
        WHERE c.utente = (SELECT utente FROM casa_case WHERE id = ?) AND d.attivo = 1 AND d.sito = 1 AND d.device_id LIKE ?
        ORDER BY d.device_id LIMIT ' . CASA_CLOUD_RELAY, [(int) $bridge['casa'], CASA_CLOUD_PREFIX . '%'])->fetchAll();
    // The bridge takes them over, the offline ones too (it cannot send those): the site stops asking Shelly for them
    // while the bridge keeps asking, or the two together went past Shelly's limit («troppe richieste»).
    foreach ($rows as $r) {
        casa_query('UPDATE casa_dispositivi SET pi_t = ? WHERE device_id = ?', [time(), $r['device_id']]);
    }
    return array_map(function ($r) { return [substr($r['device_id'], strlen(CASA_CLOUD_PREFIX)), $r['chiave']]; }, $rows);
}

// Whether the site reads and switches this device itself: a cloud- device the bridge is not sending.
function casa_cloud_by_site(array $row, $now) {
    return strpos((string) $row['device_id'], CASA_CLOUD_PREFIX) === 0 && ($row['pi_t'] === null || (int) $row['pi_t'] < $now - CASA_CLOUD_PI_QUIET);
}

// Reads the house's cloud devices that the bridge does not send, at most once every $every seconds.
// Returns whether the house has such devices (the panel then refreshes every 8 s).
function casa_cloud_poll($house, $now, $every) {
    $cfg = casa_cloud_config($house);
    if (!$cfg) {
        return false;
    }
    $rows = [];
    foreach (casa_query('SELECT device_id, pi_t FROM casa_dispositivi WHERE casa = ? AND attivo = 1 AND device_id LIKE ?',
        [(int) $house, CASA_CLOUD_PREFIX . '%'])->fetchAll() as $row) {
        if (casa_cloud_by_site($row, $now)) {
            $rows[substr($row['device_id'], strlen(CASA_CLOUD_PREFIX))] = $row['device_id'];
        }
    }
    if (!$rows) {
        return false;
    }
    if (casa_query('UPDATE casa_cloud SET letto_t = ? WHERE casa = ? AND letto_t <= ?', [$now, (int) $house, $now - $every])->rowCount() === 0) {
        return true; // read a moment ago, by this panel or another one
    }
    try {
        foreach (array_chunk(array_keys($rows), 10) as $chunk) {
            foreach (casa_cloud_get($house, $cfg, $chunk) as $e) {
                $cid = isset($e['id']) && is_string($e['id']) ? strtolower($e['id']) : '';
                $m = isset($rows[$cid]) ? casa_cloud_sample($rows[$cid], $e, $now) : null;
                $device = $m && casa_valid_sample($m) ? casa_query('SELECT * FROM casa_dispositivi WHERE device_id = ?', [$rows[$cid]])->fetch() : null;
                if ($device) {
                    casa_store_sample($device, $m);
                }
            }
        }
        casa_cloud_note($house, '', $now);
    } catch (RuntimeException $e) {
        casa_cloud_note($house, $e->getMessage(), $now);
        if ($e->getCode() === 1) {
            // Cloud unreachable: next try in 5 minutes, so the panels do not wait on the timeouts every 8 s.
            casa_query('UPDATE casa_cloud SET letto_t = ? WHERE casa = ?', [$now + CASA_CLOUD_RETRY, (int) $house]);
        }
    }
    return true;
}

// Saves server and key only after the cloud accepted the key (an empty key keeps the one saved).
function casa_cloud_save($house, $server, $key, $now) {
    $host = preg_replace('#^https?://#', '', strtolower(trim((string) $server)));
    $host = explode(':', explode('/', $host, 2)[0], 2)[0];
    if (!preg_match(CASA_CLOUD_SERVER, $host)) {
        throw new InvalidArgumentException('Server non valido: copialo dall’app Shelly (es. shelly-49-eu.shelly.cloud)');
    }
    $key = trim((string) $key);
    $old = casa_cloud_config($house);
    if ($key === '' && !$old) {
        throw new InvalidArgumentException('Inserisci la chiave di autorizzazione cloud');
    }
    if ($key !== '' && !preg_match(CASA_CLOUD_KEY, $key)) {
        throw new InvalidArgumentException('Chiave non valida: copiala dall’app Shelly, Impostazioni utente');
    }
    $cfg = ['server' => $host, 'chiave' => $key !== '' ? $key : $old['chiave']];
    if (!casa_query('SELECT 1 FROM casa_cloud WHERE casa = ?', [(int) $house])->fetch()) {
        casa_query("INSERT INTO casa_cloud (casa, server, chiave, letto_t, prossima) VALUES (?, '', '', 0, 0)", [(int) $house]);
    }
    $error = '';
    try {
        casa_cloud_refresh_list($house, $cfg, $now);
    } catch (RuntimeException $e) {
        if (in_array($e->getCode(), [1, 401], true)) {
            throw new InvalidArgumentException($e->getMessage() . ': non salvata');
        }
        $error = $e->getMessage(); // the key works but the list did not come: devices can still be added by ID
    }
    casa_query('UPDATE casa_cloud SET server = ?, chiave = ?, letto_t = 0 WHERE casa = ?', [$cfg['server'], $cfg['chiave'], (int) $house]);
    casa_cloud_note($house, $error, $now);
}

function casa_cloud_forget($house) {
    casa_query('DELETE FROM casa_cloud WHERE casa = ?', [(int) $house]);
}

// A device of the account becomes a device of the house, read by the site: own random key (nobody sends it signed).
// «Metti in…» del pannello: la casa in cui si vede uno Shelly non aggiunto, solo per l'ordine (0 = di nuovo «Da aggiungere»).
// $to è già una casa dell'account (controllata da api.php).
function casa_cloud_group($house, $cid, $to) {
    $cid = strtolower(trim((string) $cid));
    $cfg = casa_cloud_config($house);
    if (!$cfg) {
        throw new InvalidArgumentException('Prima collega Shelly Cloud');
    }
    if (!preg_match(CASA_CLOUD_ID, $cid)) {
        throw new InvalidArgumentException('ID cloud non valido: da 6 a 16 caratteri esadecimali');
    }
    $groups = json_decode((string) ($cfg['gruppi'] ?? ''), true) ?: [];
    if ($to) {
        $groups[$cid] = (int) $to;
    } else {
        unset($groups[$cid]);
    }
    casa_query('UPDATE casa_cloud SET gruppi = ? WHERE casa = ?', [$groups ? json_encode($groups) : null, (int) $house]);
}

function casa_cloud_add($house, $cid, $now) {
    $cid = strtolower(trim((string) $cid));
    $cfg = casa_cloud_config($house);
    if (!$cfg) {
        throw new InvalidArgumentException('Prima collega Shelly Cloud');
    }
    if (!preg_match(CASA_CLOUD_ID, $cid)) {
        throw new InvalidArgumentException('ID cloud non valido: da 6 a 16 caratteri esadecimali');
    }
    $name = 'Shelly ' . $cid;
    foreach (json_decode((string) $cfg['lista'], true) ?: [] as $d) {
        if (is_array($d) && ($d['id'] ?? '') === $cid) {
            $name = (string) $d['name'];
        }
    }
    casa_add_device($house, CASA_CLOUD_PREFIX . $cid, $name, bin2hex(random_bytes(32)));
    casa_query('UPDATE casa_dispositivi SET sito = 1, cs = 1 WHERE device_id = ?', [CASA_CLOUD_PREFIX . $cid]);
    casa_query('UPDATE casa_cloud SET letto_t = 0 WHERE casa = ?', [(int) $house]);
    casa_cloud_poll($house, $now, 0);
}

// Switch from the panel straight through the cloud; the new state is shown at once.
function casa_cloud_switch(array $row, $out, $on, $now) {
    $cfg = casa_cloud_config((int) $row['casa']);
    if (!$cfg) {
        throw new InvalidArgumentException('Shelly Cloud non collegato in questa casa');
    }
    $outs = (string) $row['uscite'];
    if ($out < 0 || $out >= strlen($outs)) {
        throw new InvalidArgumentException('Uscita non valida');
    }
    try {
        casa_cloud_request((int) $row['casa'], $cfg, '/v2/devices/api/set/switch',
            ['id' => substr($row['device_id'], strlen(CASA_CLOUD_PREFIX)), 'channel' => (int) $out, 'on' => (bool) $on]);
    } catch (RuntimeException $e) {
        casa_cloud_note((int) $row['casa'], $e->getMessage(), $now);
        throw new InvalidArgumentException($e->getMessage());
    }
    $outs[$out] = $on ? '1' : '0';
    casa_query('UPDATE casa_dispositivi SET uscite = ?, rele = ? WHERE device_id = ?', [$outs, (int) $outs[0], $row['device_id']]);
    casa_cloud_note((int) $row['casa'], '', $now);
}

// The box in Case e dispositivi: never the key, only whether there is one.
function casa_cloud_view($account, $house, $now) {
    $cfg = casa_cloud_config($house);
    if (!$cfg) {
        return ['connected' => false];
    }
    // 11/12: the same Shelly may already be in the site with the Casa firmware (shelly1pm-b915c3, or its MAC):
    // matched on the last 6 hex digits, the part Gen1 IDs keep.
    $firmware = [];
    foreach (casa_query("SELECT d.device_id, d.nome, d.casa, d.mac FROM casa_dispositivi d JOIN casa_case c ON c.id = d.casa
        WHERE c.utente = ? AND d.device_id NOT LIKE 'cloud-%'", [$account])->fetchAll() as $f) {
        $suffix = strtolower((string) substr(strrchr((string) $f['device_id'], '-') ?: '', 1));
        foreach ([$suffix, strtolower(str_replace(':', '', (string) $f['mac']))] as $k) {
            if (preg_match('/\A[0-9a-f]{6,}\z/', $k)) {
                $firmware[substr($k, -6)] = $f;
            }
        }
    }
    // The bridge that reads the account's cloud devices for the site: the one heard last.
    $bridge = casa_query("SELECT c.nome FROM casa_dispositivi d JOIN casa_case c ON c.id = d.casa
        WHERE c.utente = ? AND d.device_id LIKE 'casabridge-%' ORDER BY d.last_t DESC LIMIT 1", [$account])->fetchColumn();
    $groups = json_decode((string) ($cfg['gruppi'] ?? ''), true) ?: [];
    $mine = array_column(casa_houses($account), 'id');
    $list = [];
    foreach (json_decode((string) $cfg['lista'], true) ?: [] as $d) {
        if (!is_array($d) || !isset($d['id']) || !preg_match(CASA_CLOUD_ID, (string) $d['id'])) {
            continue;
        }
        $row = casa_query('SELECT d.device_id, d.pi_t, d.casa, c.utente FROM casa_dispositivi d LEFT JOIN casa_case c ON c.id = d.casa WHERE d.device_id = ?',
            [CASA_CLOUD_PREFIX . $d['id']])->fetch();
        $state = !$row ? null : ((int) $row['utente'] !== (int) $account ? 'altrove' : (casa_cloud_by_site($row, $now) ? 'sito' : 'bridge'));
        $fw = $firmware[substr(strtolower((string) $d['id']), -6)] ?? null;
        $item = ['id' => $d['id'], 'name' => (string) $d['name'], 'model' => casa_cloud_model($d['type'] ?? ''), 'online' => $d['online'] ?? null, 'state' => $state,
            // The house it is in (only one of this account): the Shelly Cloud panel groups by house.
            'house' => $row && $state !== 'altrove' ? (int) $row['casa'] : null];
        if ($fw && !$state) {
            // Not added from the cloud, but sent by the Casa firmware: shown in its house, nothing to add.
            $item = ['state' => 'firmware', 'house' => (int) $fw['casa'], 'firmware' => (string) $fw['nome']] + $item;
        } elseif ($fw && $state !== 'altrove') {
            $item['dup'] = (string) $fw['nome'];   // in the site twice: the cloud copy is to be removed
        } elseif (!$state && in_array((int) ($groups[$d['id']] ?? 0), $mine, true)) {
            $item['house'] = (int) $groups[$d['id']];   // «Metti in…»: in the house's group, not in the site
        }
        $list[] = $item;
    }
    return ['connected' => true, 'server' => $cfg['server'], 'error' => $cfg['errore'], 'ok' => $cfg['ok_t'] === null ? null : $now - (int) $cfg['ok_t'],
        'listed' => $cfg['lista_t'] === null ? null : (int) $cfg['lista_t'], 'bridge' => $bridge === false ? null : (string) $bridge, 'devices' => $list];
}

require_once __DIR__ . '/analisi.php';

// Climatizzazione: i dispositivi della casa che mandano lo stato del clima, con stanza, umidità e comando in attesa.
function casa_clima_devices($house) {
    $rows = casa_query('SELECT device_id, nome, last_t, temp, umid, clima, cs, cmd, cmd_t FROM casa_dispositivi
        WHERE casa = ? AND attivo = 1 AND clima IS NOT NULL ORDER BY ordine, nome', [(int) $house])->fetchAll();
    return array_map(function ($row) {
        $pending = !empty($row['cmd']) && (int) $row['cmd_t'] >= time() - CASA_CMD_TTL && $row['cmd'][0] === 'c' ? $row['cmd'] : null;
        return ['id' => $row['device_id'], 'name' => $row['nome'], 't' => (int) $row['last_t'],
            'temp' => $row['temp'] === null ? null : (float) $row['temp'], 'hum' => $row['umid'] === null ? null : (float) $row['umid'],
            'cl' => json_decode($row['clima'], true), 'cmd' => (bool) $row['cs'], 'pending' => $pending];
    }, $rows);
}

// Caldaia: le schede OpenTherm della casa che mandano il loro stato, con comando e fasce in attesa.
function casa_caldaia_devices($house) {
    $rows = casa_query('SELECT device_id, nome, last_t, cald, cald_x, cs, cmd, cmd_t, cald_f, cald_ft FROM casa_dispositivi
        WHERE casa = ? AND attivo = 1 AND cald IS NOT NULL ORDER BY ordine, nome', [(int) $house])->fetchAll();
    return array_map(function ($row) {
        $now = time();
        $pending = !empty($row['cmd']) && (int) $row['cmd_t'] >= $now - CASA_CMD_TTL && $row['cmd'][0] === 'k' ? $row['cmd'] : null;
        $fasce = $row['cald_f'] !== null && (int) $row['cald_ft'] >= $now - CASA_CMD_TTL ? ($row['cald_f'] === '-' ? '' : $row['cald_f']) : null;
        return ['id' => $row['device_id'], 'name' => $row['nome'], 't' => (int) $row['last_t'], 'cd' => json_decode($row['cald'], true),
            'cx' => $row['cald_x'] === null ? null : json_decode($row['cald_x'], true), 'cmd' => (bool) $row['cs'], 'pending' => $pending, 'pendingFasce' => $fasce];
    }, $rows);
}

// VMC della casa: ultimo stato e watt della sua prima linea (la presa che la alimenta), se la manda.
function casa_vmc_devices($house) {
    $rows = casa_query('SELECT d.device_id, d.nome, d.last_t, d.vmc, k.w FROM casa_dispositivi d
        LEFT JOIN casa_canali k ON k.device_id = d.device_id AND k.canale = 0
        WHERE d.casa = ? AND d.attivo = 1 AND d.vmc IS NOT NULL ORDER BY d.ordine, d.nome', [(int) $house])->fetchAll();
    return array_map(function ($row) {
        return ['id' => $row['device_id'], 'name' => $row['nome'], 't' => (int) $row['last_t'], 'vm' => json_decode($row['vmc'], true),
            'w' => $row['w'] === null ? null : (float) $row['w']];
    }, $rows);
}

function casa_caldaia_row($id) {
    $row = casa_query('SELECT device_id, cs, cald FROM casa_dispositivi WHERE device_id = ?', [$id])->fetch();
    if (!$row || $row['cald'] === null) {
        throw new InvalidArgumentException('Questo dispositivo non è una caldaia');
    }
    if (empty($row['cs'])) {
        throw new InvalidArgumentException('La caldaia non accetta comandi dal sito: attivali nella sua pagina, in Invio al sito Consumi');
    }
    return $row;
}

// Comando della caldaia chiesto dal pannello: arriva alla scheda nella risposta al suo prossimo invio.
function casa_caldaia_command($id, $campo, $valore, $now) {
    $row = casa_caldaia_row($id);
    if (!is_int($campo) || !isset(CASA_CALD_CMDS[$campo]) || !is_int($valore) || $valore < CASA_CALD_CMDS[$campo][0] || $valore > CASA_CALD_CMDS[$campo][1]) {
        throw new InvalidArgumentException('Comando non valido');
    }
    // Modo e acqua calda subito solo per la pompa di calore, pulizia solo per la biomassa.
    if (isset(CASA_CALD_CMDS_TIPO[$campo]) && (json_decode($row['cald'], true)['ti'] ?? 0) !== CASA_CALD_CMDS_TIPO[$campo]) {
        throw new InvalidArgumentException('Comando non valido per questo apparecchio');
    }
    casa_query('UPDATE casa_dispositivi SET cmd = ?, cmd_t = ?, veloce_t = ? WHERE device_id = ?', ["k$campo:$valore", $now, $now + CASA_FAST_SECONDS, $id]);
}

// Programma della caldaia dal pannello: le fasce nuove, tutte insieme.
function casa_caldaia_programma($id, $fasce, $now) {
    casa_caldaia_row($id);
    if (!casa_cald_fasce_ok($fasce)) {
        throw new InvalidArgumentException('Fasce non valide');
    }
    casa_query('UPDATE casa_dispositivi SET cald_f = ?, cald_ft = ?, veloce_t = ? WHERE device_id = ?', [$fasce === '' ? '-' : $fasce, $now, $now + CASA_FAST_SECONDS, $id]);
}

// Comando del clima chiesto dal pannello: arriva al Wemos nella risposta al suo prossimo invio (ogni 5 s per 2 minuti).
function casa_clima_command($id, $campo, $valore, $now) {
    $row = casa_query('SELECT device_id, cs, clima FROM casa_dispositivi WHERE device_id = ?', [$id])->fetch();
    if (!$row || $row['clima'] === null) {
        throw new InvalidArgumentException('Questo dispositivo non è un clima');
    }
    if (empty($row['cs'])) {
        throw new InvalidArgumentException('Il clima non accetta comandi dal sito: attivali nella sua pagina, in Invio al sito Consumi');
    }
    if (!is_int($campo) || !isset(CASA_CLIMA_CMDS[$campo]) || !is_int($valore) || $valore < CASA_CLIMA_CMDS[$campo][0] || $valore > CASA_CLIMA_CMDS[$campo][1]) {
        throw new InvalidArgumentException('Comando non valido');
    }
    casa_query('UPDATE casa_dispositivi SET cmd = ?, cmd_t = ?, veloce_t = ? WHERE device_id = ?', ["c$campo:$valore", $now, $now + CASA_FAST_SECONDS, $id]);
}

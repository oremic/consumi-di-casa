<?php
// Panel data. Every action requires the logged-in session; writes also require the CSRF token.
require __DIR__ . '/lib.php';
casa_security_headers();
casa_start_session();

function reply($data, $code = 200) {
    http_response_code($code);
    header('Content-Type: application/json');
    echo json_encode($data);
    exit;
}

function send_csv($name, array $report) {
    header('Content-Type: text/csv; charset=utf-8');
    header('Content-Disposition: attachment; filename="' . $name . '"');
    $out = fopen('php://output', 'w');
    $head = ['periodo'];
    foreach ($report['series'] as $s) {
        array_push($head, "{$s['name']} prelievo kWh", "{$s['name']} immissione kWh", "{$s['name']} picco W");
        if ($report['priced']) {
            $head[] = "{$s['name']} spesa stimata euro";
        }
    }
    fputcsv($out, $head, ';');
    foreach ($report['labels'] as $n => $label) {
        $row = [$label];
        foreach ($report['series'] as $s) {
            array_push($row, round($s['i'][$n] / 1000, 3), round($s['e'][$n] / 1000, 3), $s['pk'][$n]);
            if ($report['priced']) {
                $row[] = round($s['c'][$n], 2);
            }
        }
        fputcsv($out, $row, ';');
    }
    exit;
}

function input_house(array $user, $value) {
    $house = casa_house((int) $user['id'], (int) $value);
    if (!$house) {
        reply(['error' => 'Casa non trovata'], 404);
    }
    return (int) $house['id'];
}

function handle_account($action, array $input, array $user) {
    if ($action === 'password') {
        if (!password_verify((string) ($input['current'] ?? ''), $user['hash'])) {
            reply(['error' => 'Password attuale errata'], 400);
        }
        casa_set_password((int) $user['id'], (string) ($input['next'] ?? ''));
        reply(['ok' => true]);
    }
    // Only the main account manages the others.
    if (!casa_is_admin($user)) {
        reply(['error' => 'Operazione riservata all’account principale'], 403);
    }
    $target = (int) ($input['account'] ?? 0);
    if ($action === 'account_add') {
        casa_add_account((string) ($input['name'] ?? ''), (string) ($input['password'] ?? ''));
    } elseif ($action === 'account_password' && casa_account($target)) {
        casa_set_password($target, (string) ($input['password'] ?? ''));
    } elseif ($action === 'account_remove' && casa_account($target)) {
        casa_remove_account($target);
    } else {
        reply(['error' => 'Operazione non valida'], 400);
    }
    reply(['ok' => true]);
}

function handle_write($action, array $input, array $user) {
    $account = (int) $user['id'];
    if (in_array($action, ['password', 'account_add', 'account_password', 'account_remove'], true)) {
        handle_account($action, $input, $user);
    }
    if ($action === 'alerts') {
        casa_set_alert_email($account, $input['email'] ?? '');
        reply(['ok' => true]);
    }
    if ($action === 'alerts_token') {
        casa_new_alert_token($account);
        reply(['ok' => true]);
    }
    if ($action === 'alerts_test') {
        $email = casa_alerts($account)['email'];
        if (!$email || !casa_mail($email, 'Prova degli avvisi', "Gli avvisi del bridge arriveranno a questo indirizzo.\n")) {
            reply(['error' => $email ? 'Il sito non è riuscito a inviare la mail' : 'Prima salva un indirizzo'], 400);
        }
        reply(['ok' => true]);
    }
    if ($action === 'bridge_cmd') {
        $bridge = casa_device($account, (string) ($input['dev'] ?? ''));
        if (!$bridge || !casa_is_bridge($bridge['device_id']) || empty($bridge['attivo'])) {
            reply(['error' => 'Bridge non trovato'], 404);
        }
        reply(['ok' => true, 'q' => casa_bridge_command($bridge, $input['i'] ?? -1, $input['v'] ?? null, time())]);
    }
    if ($action === 'bridge_layout') {
        $bridge = casa_device($account, (string) ($input['dev'] ?? ''));
        if (!$bridge || !casa_is_bridge($bridge['device_id'])) {
            reply(['error' => 'Bridge non trovato'], 404);
        }
        casa_set_bridge_layout($bridge, (array) ($input['items'] ?? []));
        reply(['ok' => true]);
    }
    if ($action === 'house_add') {
        reply(['ok' => true, 'house' => casa_add_house($account, $input['name'] ?? '')]);
    }
    if ($action === 'house_rename' || $action === 'house_remove') {
        $house = input_house($user, $input['house'] ?? 0);
        $action === 'house_rename' ? casa_rename_house($account, $house, $input['name'] ?? '') : casa_remove_house($account, $house);
        reply(['ok' => true]);
    }
    if (in_array($action, ['cloud_save', 'cloud_forget', 'cloud_list', 'cloud_add', 'cloud_group'], true)) {
        // Shelly Cloud of the house: the key goes in, never comes back.
        $house = input_house($user, $input['house'] ?? 0);
        if ($action === 'cloud_save') {
            casa_cloud_save($house, $input['server'] ?? '', $input['key'] ?? '', time());
        } elseif ($action === 'cloud_forget') {
            casa_cloud_forget($house);
        } elseif ($action === 'cloud_add') {
            casa_cloud_add($house, $input['cid'] ?? '', time());
        } elseif ($action === 'cloud_group') {
            // Solo l'ordine del pannello: la casa scelta deve essere dell'utente, 0 la toglie.
            $to = (int) ($input['to'] ?? 0);
            casa_cloud_group($house, $input['cid'] ?? '', $to ? input_house($user, $to) : 0);
        } else {
            $cfg = casa_cloud_config($house);
            if (!$cfg) {
                reply(['error' => 'Prima collega Shelly Cloud'], 400);
            }
            try {
                casa_cloud_refresh_list($house, $cfg, time());
                casa_cloud_note($house, '', time());
            } catch (RuntimeException $e) {
                casa_cloud_note($house, $e->getMessage(), time());
                reply(['error' => $e->getMessage()], 502);
            }
        }
        reply(['ok' => true]);
    }
    if ($action === 'bridge_dash') {
        // Whether the bridge's devices join the house dashboard.
        $house = input_house($user, $input['house'] ?? 0);
        casa_query('UPDATE casa_case SET bridge_dash = ? WHERE id = ?', [empty($input['on']) ? 0 : 1, $house]);
        reply(['ok' => true]);
    }
    if (in_array($action, ['room_add', 'room_rename', 'room_remove', 'layout'], true)) {
        $house = input_house($user, $input['house'] ?? 0);
        if ($action === 'room_add') {
            reply(['ok' => true, 'room' => casa_add_room($house, $input['name'] ?? '')]);
        }
        if ($action === 'layout') {
            casa_set_layout($house, (array) ($input['rooms'] ?? []), (array) ($input['devices'] ?? []));
            reply(['ok' => true]);
        }
        $room = (int) ($input['room'] ?? 0);
        if (!casa_room($house, $room)) {
            reply(['error' => 'Stanza non trovata'], 404);
        }
        $action === 'room_rename' ? casa_rename_room($house, $room, $input['name'] ?? '') : casa_remove_room($house, $room);
        reply(['ok' => true]);
    }
    if ($action === 'probe_room') {
        // Clima: la sonda di un dispositivo sta in un'altra stanza (null: quella del dispositivo).
        $house = input_house($user, $input['house'] ?? 0);
        $id = trim(strtolower((string) ($input['id'] ?? '')));
        if (!casa_valid_id($id) || !casa_device($account, $id)) {
            reply(['error' => 'Dispositivo non valido'], 400);
        }
        casa_set_probe_room($house, $id, isset($input['room']) && $input['room'] !== null && $input['room'] !== '' ? (int) $input['room'] : null);
        reply(['ok' => true]);
    }
    if ($action === 'energia_opzioni') {
        $house = input_house($user, $input['house'] ?? 0);
        $limit = isset($input['limit']) && $input['limit'] !== null && $input['limit'] !== '' ? (int) $input['limit'] : null;
        casa_set_energy_options($house, $limit, !empty($input['alerts']));
        reply(['ok' => true]);
    }
    if ($action === 'price' || $action === 'price_remove') {
        $house = input_house($user, $input['house'] ?? 0);
        $from = $input['from'] ?? '';
        $price = $action === 'price' ? ($input['price'] ?? 0) : 1;
        if (!casa_valid_price($from, $price)) {
            reply(['error' => 'Data o prezzo non validi: il prezzo va da 0 a 10 euro al kWh'], 400);
        }
        if ($action === 'price') {
            casa_set_price($house, $from, $price);
            $previous = $input['previous'] ?? '';
            if ($previous !== '' && $previous !== $from) {
                casa_query('DELETE FROM casa_tariffe WHERE casa = ? AND dal = ?', [$house, $previous]);
            }
        } else {
            casa_query('DELETE FROM casa_tariffe WHERE casa = ? AND dal = ?', [$house, $from]);
        }
        reply(['ok' => true]);
    }
    $id = isset($input['id']) ? trim(strtolower((string) $input['id'])) : '';
    if (!casa_valid_id($id)) {
        reply(['error' => 'ID non valido: usa quello mostrato dallo Shelly, ad esempio shellyem-777716'], 400);
    }
    // A device of another account is answered exactly like a missing one.
    $known = (bool) casa_device($account, $id);
    // The device creates its own code: the panel only stores what the user pastes.
    $key = trim(strtolower((string) ($input['key'] ?? '')));
    if (($action === 'add' || $action === 'rotate') && !preg_match('/\A[0-9a-f]{64}\z/', $key)) {
        reply(['error' => 'Codice non valido: copia i 64 caratteri dalla pagina dello Shelly'], 400);
    }
    if ($action === 'add') {
        casa_add_device(input_house($user, $input['house'] ?? 0), $id, $input['name'] ?? '', $key);
    } elseif ($action === 'rotate' && $known) {
        casa_query('UPDATE casa_dispositivi SET chiave = ? WHERE device_id = ?', [$key, $id]);
    } elseif ($action === 'rename' && $known) {
        $name = trim((string) ($input['name'] ?? ''));
        if (!casa_valid_name($name)) {
            reply(['error' => 'Nome non valido: da 1 a 40 caratteri'], 400);
        }
        casa_query('UPDATE casa_dispositivi SET nome = ? WHERE device_id = ?', [$name, $id]);
    } elseif ($action === 'move' && $known) {
        casa_move_device($id, input_house($user, $input['house'] ?? 0));
    } elseif ($action === 'device_room' && $known) {
        // Finestra ⚙ del dispositivo: stanza della sua casa (0 = senza stanza).
        $room = (int) ($input['room'] ?? 0);
        $house = (int) casa_device($account, $id)['casa'];
        if ($room && !casa_room($house, $room)) {
            reply(['error' => 'Stanza non trovata'], 404);
        }
        casa_query('UPDATE casa_dispositivi SET stanza = ? WHERE device_id = ?', [$room ?: null, $id]);
    } elseif ($action === 'toggle' && $known) {
        casa_query('UPDATE casa_dispositivi SET attivo = 1 - attivo WHERE device_id = ?', [$id]);
    } elseif ($action === 'remove' && $known) {
        casa_query('DELETE FROM casa_dispositivi WHERE device_id = ?', [$id]);
    } elseif ($action === 'forget' && in_array($id, array_column(casa_rejected($user), 'id'), true)) {
        casa_query('DELETE FROM casa_rifiutati WHERE device_id = ?', [$id]);
    } elseif ($action === 'fw_update' && $known) {
        // The device installs it at its next send, only if it verified that version itself.
        $row = casa_query('SELECT fw_disp FROM casa_dispositivi WHERE device_id = ?', [$id])->fetch();
        if (!$row || empty($row['fw_disp'])) {
            reply(['error' => 'Il dispositivo non ha segnalato una versione nuova firmata'], 400);
        }
        casa_query('UPDATE casa_dispositivi SET agg = ?, agg_t = ? WHERE device_id = ?', [$row['fw_disp'], time(), $id]);
    } elseif ($action === 'clima_cmd' && $known) {
        casa_clima_command($id, $input['campo'] ?? null, $input['valore'] ?? null, time());
    } elseif ($action === 'cald_cmd' && $known) {
        casa_caldaia_command($id, $input['campo'] ?? null, $input['valore'] ?? null, time());
    } elseif ($action === 'cald_prog' && $known) {
        casa_caldaia_programma($id, $input['fasce'] ?? null, time());
    } elseif ($action === 'device_cmd' && $known) {
        // Switch from the panel without a bridge: delivered in the reply to the device's next send.
        $row = casa_query('SELECT device_id, cs, uscite, tapp, mac, casa, pi_t FROM casa_dispositivi WHERE device_id = ?', [$id])->fetch();
        if ($row && !isset($input['cover']) && casa_cloud_by_site($row, time()) && casa_cloud_config((int) $row['casa'])) {
            // Shelly Cloud read by the site: switched now through the cloud, not at the next send.
            casa_cloud_switch($row, (int) ($input['out'] ?? -1), !empty($input['on']), time());
            reply(['ok' => true]);
        }
        if (!$row || empty($row['cs'])) {
            reply(['error' => 'Il dispositivo non accetta comandi dal sito: attivali nella sua pagina, in Invio consumi'], 400);
        }
        if (isset($input['cover'])) {
            // Shutter: position 0-100 or stop (101).
            $cover = (int) $input['cover'];
            $pos = !empty($input['stop']) ? 101 : (int) ($input['pos'] ?? -1);
            if ($cover < 0 || $cover >= count(array_filter(explode(';', (string) $row['tapp']), 'strlen')) || $pos < 0 || $pos > 101) {
                reply(['error' => 'Tapparella o posizione non valida'], 400);
            }
            $cmd = "w$cover:$pos";
        } else {
            $out = (int) ($input['out'] ?? -1);
            if ($out < 0 || $out >= strlen((string) $row['uscite'])) {
                reply(['error' => 'Uscita non valida'], 400);
            }
            $cmd = $out . ':' . (empty($input['on']) ? 0 : 1);
        }
        casa_query('UPDATE casa_dispositivi SET cmd = ?, cmd_t = ?, veloce_t = ? WHERE device_id = ?', [$cmd, time(), time() + CASA_FAST_SECONDS, $id]);
        // The same relay or shutter also in a bridge of the house: the bridge runs it within seconds (the device
        // still gets the same command at its next send, which changes nothing).
        if (isset($input['cover'])) {
            casa_bridge_device_cmd($row, [1], $cover, $pos === 101 ? -1 : $pos, time());
        } else {
            casa_bridge_device_cmd($row, [2, 3, 6, 7], $out, empty($input['on']) ? 0 : 1, time());
        }
    } elseif ($action === 'channel' && $known) {
        casa_query('UPDATE casa_canali SET nel_totale = ? WHERE device_id = ? AND canale = ?',
            [empty($input['total']) ? 0 : 1, $id, (int) ($input['channel'] ?? -1)]);
    } else {
        reply(['error' => 'Operazione non valida'], 400);
    }
    reply(['ok' => true]);
}

function handle_read($action, array $user) {
    $account = (int) $user['id'];
    if ($action === 'houses') {
        reply(['houses' => casa_houses($account), 'user' => $user['username'], 'admin' => casa_is_admin($user)]);
    }
    if ($action === 'accounts') {
        if (!casa_is_admin($user)) {
            reply(['error' => 'Operazione riservata all’account principale'], 403);
        }
        reply(['accounts' => array_map(function ($row) {
            return ['id' => (int) $row['id'], 'name' => $row['username'], 'houses' => (int) $row['case_n'], 'devices' => (int) $row['dispositivi_n']];
        }, casa_accounts())]);
    }
    if ($action === 'alerts') {
        $row = casa_alerts($account);
        reply(['email' => $row['email'] ?? '', 'token' => $row['token']]);
    }
    $house = input_house($user, $_GET['casa'] ?? 0);
    if ($action === 'devices') {
        $list = [];
        foreach (casa_query('SELECT device_id, nome, attivo, last_t, fw, fw_disp, modello, rssi, agg, agg_t, sito FROM casa_dispositivi WHERE casa = ? ORDER BY nome', [$house])->fetchAll() as $row) {
            $channels = casa_query('SELECT canale, nome, nel_totale, acceso FROM casa_canali WHERE device_id = ? ORDER BY canale', [$row['device_id']])->fetchAll();
            $list[] = ['id' => $row['device_id'], 'name' => $row['nome'], 'enabled' => (bool) $row['attivo'], 'last' => $row['last_t'],
                'fw' => $row['fw'], 'fwNew' => $row['fw_disp'], 'model' => $row['modello'],
                'rssi' => $row['rssi'] === null ? null : (int) $row['rssi'],
                'queued' => $row['agg'] && (int) $row['agg_t'] > time() - 86400 ? $row['agg'] : null, 'site' => !empty($row['sito']),
                'channels' => array_map(function ($c) {
                    return ['index' => (int) $c['canale'], 'name' => $c['nome'], 'total' => (bool) $c['nel_totale'], 'on' => (bool) $c['acceso']];
                }, $channels)];
        }
        reply(['devices' => $list, 'rejected' => casa_rejected($user), 'houses' => casa_houses($account), 'now' => time()]);
    }
    if ($action === 'prices') {
        reply(['prices' => casa_prices($house)]);
    }
    if ($action === 'cloud') {
        reply(casa_cloud_view($account, $house, time()));
    }
    if ($action === 'clima' || $action === 'energia') {
        $span = isset($_GET['range']) ? (string) $_GET['range'] : '24h';
        if (!isset(CASA_SPANS[$span]) || ($action === 'clima' && $span === '1y')) {
            reply(['error' => 'Periodo non valido'], 400);
        }
        reply($action === 'clima' ? casa_clima_view($house, $span, time()) : casa_energia_view($house, $span, time()));
    }
    if ($action === 'climatizzazione') {
        // Pannello aperto: i clima con i comandi dal sito mandano ogni 5 s per un paio di minuti.
        casa_query('UPDATE casa_dispositivi SET veloce_t = ? WHERE casa = ? AND cs = 1 AND (clima IS NOT NULL OR cald IS NOT NULL) AND (veloce_t IS NULL OR veloce_t < ?)',
            [time() + CASA_FAST_SECONDS, $house, time() + CASA_FAST_SECONDS - 30]);
        reply(['clima' => casa_clima_devices($house), 'caldaia' => casa_caldaia_devices($house), 'vmc' => casa_vmc_devices($house), 'pi' => casa_pi_extra($house, time()), 'now' => time()]);
    }
    $device = isset($_GET['dev']) ? $_GET['dev'] : '';
    if ($device !== CASA_TOTAL && (!casa_valid_id($device) || !casa_device($account, $device))) {
        reply(['error' => 'Dispositivo non valido'], 400);
    }
    if ($action === 'cald_storico') {
        $span = isset($_GET['range']) ? (string) $_GET['range'] : '48h';
        if (!isset(CASA_CALD_SPANS[$span])) {
            reply(['error' => 'Periodo non valido'], 400);
        }
        reply(casa_cald_storico($device, $span, time()));
    }
    if ($action === 'bridge' && casa_is_bridge($device)) {
        casa_bridge_watch($device, time()); // Panel open: the bridge asks every few seconds.
        $status = casa_status($device, time());
        $house = (int) casa_device($account, $device)['casa'];
        $list = $status['state'] && isset($status['state']['d']) && is_array($status['state']['d']) ? $status['state']['d'] : [];
        reply($status + ['rooms' => casa_rooms($house), 'hidden' => casa_matter_hidden($house, $device, $list)]);
    }
    if ($action === 'live') {
        // Someone is looking: the devices that take commands from the site send every few seconds for a while.
        casa_query('UPDATE casa_dispositivi SET veloce_t = ? WHERE casa = ? AND cs = 1 AND (veloce_t IS NULL OR veloce_t < ?)',
            [time() + CASA_FAST_SECONDS, $house, time() + CASA_FAST_SECONDS - 30]);
        // Shelly Cloud devices the site reads itself: read now if the last reading is older than a few seconds.
        $cloud = casa_cloud_poll($house, time(), CASA_CLOUD_PANEL);
        reply(casa_live($house, $device) + ['cloud' => $cloud]);
    }
    if ($action === 'report') {
        $kind = isset($_GET['kind']) ? $_GET['kind'] : '';
        $value = isset($_GET['value']) ? $_GET['value'] : '';
        $patterns = ['day' => '/\A\d{4}-\d{2}-\d{2}\z/', 'month' => '/\A\d{4}-\d{2}\z/', 'year' => '/\A\d{4}\z/'];
        if (!isset($patterns[$kind]) || !preg_match($patterns[$kind], $value)) {
            reply(['error' => 'Periodo non valido'], 400);
        }
        $report = casa_report($house, $device, $kind, $value);
        if (!empty($_GET['csv'])) {
            send_csv("consumi-$device-$value.csv", $report);
        }
        reply($report);
    }
    reply(['error' => 'Azione sconosciuta'], 400);
}

try {
    $user = casa_activated() && !empty($_SESSION['uid']) ? casa_account($_SESSION['uid']) : null;
    // La sessione qui si legge soltanto: chiusa subito, le richieste dello stesso pannello non si aspettano a vicenda.
    session_write_close();
    if (!$user) {
        reply(['error' => 'Accesso richiesto'], 401);
    }
    casa_upgrade();
    $action = isset($_GET['a']) ? $_GET['a'] : '';
    if ($_SERVER['REQUEST_METHOD'] === 'POST') {
        $sent = isset($_SERVER['HTTP_X_CSRF']) ? $_SERVER['HTTP_X_CSRF'] : '';
        if (!hash_equals($_SESSION['csrf'], $sent)) {
            reply(['error' => 'Sessione scaduta: ricarica la pagina'], 403);
        }
        handle_write($action, json_decode((string) file_get_contents('php://input'), true) ?: [], $user);
    }
    handle_read($action, $user);
} catch (InvalidArgumentException $e) {
    reply(['error' => $e->getMessage()], 400);
} catch (PDOException $e) {
    reply(['error' => 'Database non disponibile'], 503);
}

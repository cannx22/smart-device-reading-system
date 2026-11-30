-- ═══════════════════════════════════════════════════════════════════════
-- 006 — Hazır katalog: ölçüm türleri ve su idaresinin tipik cihaz tipleri.
-- Yeni bir ölçüm/cihaz türü eklemek için kod değil, buraya (veya arayüzden) satır eklenir.
-- ═══════════════════════════════════════════════════════════════════════

INSERT INTO metrics (code, name, unit, kind, decimals) VALUES
    -- Hacim / debi
    ('volume',             'Endeks (toplam hacim)',      'm³',    'counter', 3),
    ('volume_reverse',     'Ters yön hacim',             'm³',    'counter', 3),
    ('flow',               'Anlık debi',                 'm³/h',  'gauge',   3),
    -- Basınç / seviye
    ('pressure',           'Basınç',                     'bar',   'gauge',   2),
    ('level',              'Seviye',                     'm',     'gauge',   2),
    ('level_pct',          'Doluluk',                    '%',     'gauge',   0),
    -- Su kalitesi
    ('chlorine',           'Serbest klor',               'mg/L',  'gauge',   2),
    ('turbidity',          'Bulanıklık',                 'NTU',   'gauge',   2),
    ('ph',                 'pH',                         '',      'gauge',   2),
    ('conductivity',       'İletkenlik',                 'µS/cm', 'gauge',   0),
    ('water_temperature',  'Su sıcaklığı',               '°C',    'gauge',   1),
    -- Enerji / pompa
    ('energy',             'Enerji (toplam)',            'kWh',   'counter', 2),
    ('power',              'Aktif güç',                  'kW',    'gauge',   2),
    ('voltage',            'Gerilim',                    'V',     'gauge',   1),
    ('current',            'Akım',                       'A',     'gauge',   1),
    ('power_factor',       'Güç faktörü',                '',      'gauge',   2),
    ('frequency',          'Frekans',                    'Hz',    'gauge',   1),
    ('operating_hours',    'Çalışma saati',              'h',     'counter', 1),
    ('pump_running',       'Pompa çalışıyor',            '',      'state',   0),
    ('valve_open',         'Vana açık',                  '',      'state',   0),
    -- Çevre
    ('temperature',        'Ortam sıcaklığı',            '°C',    'gauge',   1),
    ('rain',               'Yağış (toplam)',             'mm',    'counter', 1),
    -- Cihaz sağlığı / haberleşme
    ('battery_pct',        'Pil',                        '%',     'gauge',   0),
    ('battery_v',          'Pil gerilimi',               'V',     'gauge',   2),
    ('rssi',               'Sinyal gücü (RSSI)',         'dBm',   'gauge',   0),
    ('snr',                'Sinyal/gürültü (SNR)',       'dB',    'gauge',   1),
    -- Cihaz alarm bitleri (0/1)
    ('alarm_leak',         'Kaçak alarmı',               '',      'state',   0),
    ('alarm_burst',        'Patlak / aşırı debi',        '',      'state',   0),
    ('alarm_reverse_flow', 'Ters akış',                  '',      'state',   0),
    ('alarm_tamper',       'Müdahale (mıknatıs/kapak)',  '',      'state',   0),
    ('alarm_battery',      'Pil zayıf / bitti',          '',      'state',   0),
    ('alarm_dry',          'Boş boru / su yok',          '',      'state',   0),
    ('alarm_fault',        'Cihaz arızası',              '',      'state',   0);

-- Global cihaz tipleri (tüm kurumlar kullanabilir)
INSERT INTO device_types (org_id, code, name, category, medium, manufacturer, model, protocol, decoder, metrics, settings) VALUES
    (NULL, 'polymeter-lora',     'Polymeter LoRaWAN soğuk su sayacı', 'water_meter', 'cold_water', 'Polymeter', 'LoRaWAN', 'lorawan', 'polymeter-bvt',
        '{volume,battery_pct,rssi,snr,alarm_leak,alarm_reverse_flow,alarm_tamper,alarm_battery,alarm_fault,alarm_burst,valve_open}', '{"stale_hours": 240}'),
    (NULL, 'lora-water-meter',   'LoRaWAN su sayacı (genel)',         'water_meter', 'cold_water', NULL, NULL, 'lorawan', 'chirpstack',
        '{volume,battery_pct,rssi,snr,alarm_leak,alarm_reverse_flow,alarm_tamper}', '{"stale_hours": 72}'),
    (NULL, 'nbiot-water-meter',  'NB-IoT su sayacı',                  'water_meter', 'cold_water', NULL, NULL, 'nbiot', 'generic-json',
        '{volume,battery_pct,rssi,alarm_leak,alarm_reverse_flow,alarm_tamper,valve_open}', '{"stale_hours": 48}'),
    (NULL, 'mbus-water-meter',   'M-Bus su sayacı (kablolu)',         'water_meter', 'cold_water', NULL, NULL, 'mbus', 'mbus',
        '{volume,flow,water_temperature,alarm_fault}', '{"stale_hours": 48}'),
    (NULL, 'mbus-hot-water',     'M-Bus sıcak su sayacı',             'water_meter', 'hot_water', NULL, NULL, 'mbus', 'mbus',
        '{volume,flow,water_temperature,alarm_fault}', '{"stale_hours": 48}'),
    (NULL, 'wmbus-water-meter',  'Kablosuz M-Bus (wM-Bus) su sayacı', 'water_meter', 'cold_water', NULL, NULL, 'wmbus', 'generic-json',
        '{volume,battery_pct,alarm_leak,alarm_burst,alarm_reverse_flow,alarm_tamper,alarm_dry}', '{"stale_hours": 48}'),
    (NULL, 'manual-water-meter', 'Mekanik sayaç (elle okuma)',        'water_meter', 'cold_water', NULL, NULL, 'manual', 'generic-json',
        '{volume}', '{"stale_hours": 2160}'),
    (NULL, 'em-flowmeter',       'Elektromanyetik debimetre (ana hat)', 'bulk_meter', 'cold_water', NULL, NULL, 'modbus', 'generic-json',
        '{volume,volume_reverse,flow,pressure,alarm_dry,alarm_fault}', '{"stale_hours": 2}'),
    (NULL, 'bulk-meter-nbiot',   'Bölge giriş sayacı (NB-IoT data logger)', 'bulk_meter', 'cold_water', NULL, NULL, 'nbiot', 'generic-json',
        '{volume,flow,pressure,battery_pct}', '{"stale_hours": 24}'),
    (NULL, 'pressure-logger',    'Basınç kaydedici',                  'pressure', NULL, NULL, NULL, 'nbiot', 'generic-json',
        '{pressure,battery_pct,rssi}', '{"stale_hours": 24}'),
    (NULL, 'level-sensor',       'Depo / kuyu seviye sensörü',        'level', NULL, NULL, NULL, 'modbus', 'generic-json',
        '{level,level_pct,water_temperature}', '{"stale_hours": 2}'),
    (NULL, 'quality-analyzer',   'Su kalitesi analizörü (klor/bulanıklık/pH)', 'quality', NULL, NULL, NULL, 'modbus', 'generic-json',
        '{chlorine,turbidity,ph,conductivity,water_temperature}', '{"stale_hours": 2}'),
    (NULL, 'pump-station',       'Pompa istasyonu PLC / motor koruma', 'pump', NULL, NULL, NULL, 'modbus', 'generic-json',
        '{pump_running,power,energy,operating_hours,current,voltage,frequency,pressure,flow,alarm_fault}', '{"stale_hours": 1}'),
    (NULL, 'energy-analyzer',    'Enerji analizörü / elektrik sayacı', 'energy', 'electricity', NULL, NULL, 'modbus', 'generic-json',
        '{energy,power,voltage,current,power_factor,frequency}', '{"stale_hours": 2}'),
    (NULL, 'motorized-valve',    'Motorlu vana / aktüatör',           'valve', NULL, NULL, NULL, 'modbus', 'generic-json',
        '{valve_open,pressure,alarm_fault}', '{"stale_hours": 24}'),
    (NULL, 'rain-gauge',         'Yağış ölçer',                       'weather', NULL, NULL, NULL, 'lorawan', 'chirpstack',
        '{rain,temperature,battery_pct}', '{"stale_hours": 24}'),
    (NULL, 'generic-device',     'Genel cihaz',                       'other', NULL, NULL, NULL, 'http', 'generic-json',
        '{}', '{"stale_hours": 48}');

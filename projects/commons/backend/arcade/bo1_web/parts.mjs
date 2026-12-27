// Which 1 MB parts of the game's files a player reads in the first seconds of a map.
// Recorded from first visits; the game asks for exactly these parts under exactly these names (web_io.cpp).
export const PART_BYTES = 1048576;
export const STORE = 'cozy-bo1-fridge-v1';
export const KEEP_BYTES = 1.5e9;

const MULTIPLAYER_FILES = [
  ['game', 'default_mp.xex'],
  ['update', 'default_mp.xexp'],
  ['update', 'patch_mp.ff'],
  ['update', 'img_patch.pak', '0'],
  ['game', 'code_post_gfx_mp.ff'],
  ['game', 'snd_dev.english.pak'],
  ['game', 'snd_dev.all.pak'],
  ['update', 'patch_ui_mp.ff'],
  ['game', 'ui_mp.ff'],
  ['game', 'common_mp.ff'],
  ['game', 'ui_viewer_mp.ff'],
];

const ZOMBIES_FILES = [
  ['game', 'default.xex'],
  ['update', 'default.xexp'],
  ['update', 'patch.ff'],
  ['game', 'code_post_gfx.ff'],
  ['game', 'treyarch.bik', '0-12'],
  ['game', 'snd_dev.english.pak'],
  ['game', 'snd_dev.all.pak'],
  ['update', 'patch_ui.ff'],
  ['game', 'frontend.ff'],
];

const mapFiles = (mode, map) => (mode === 'mp' ? [...MULTIPLAYER_FILES, ['game', `${map}.ff`]] : [
  ...ZOMBIES_FILES,
  ...(map === 'zombietron' ? [] : [['update', 'img_patch.pak', '0-1'], ['update', 'common_zombie_patch.ff'], ['game', 'common_zombie.ff']]),
  ['game', `${map}_load.bik`],
  ['update', `${map}_patch.ff`],
  ['game', `${map}.ff`],
]);

// The big shared files, and the parts each map reads from them, in this order. Pictures come last:
// Zombies reads most of them after the player is in the game.
const BIG_FILES = ['images_low.pak', 'snd.english.pak', 'snd.all.pak', 'images.pak'];

const NEW_MAP = ['0-1 9-13 23 26-28 30-32 35 38 41-42 45-47 50-52 55', '0', '0 366 621', '0 4-5 39-41 217 254'];

const MAP_PARTS = {
  mp_array: [
    '0-1 6 9-14 22-33 35-52 54-55',
    '0 128 138',
    '0 23-24 29-30 38 53 366 372 621',
    '0 4-5 13 18-19 39-42 55 68-69 71-72 99-105 124 126-128 217-219 231 235-236 245 248-249 254-256 259 261'
      + ' 396-403 405-406 417-420 427-431 437 441 494 519-520 532 559 725-726 745-749 770-771 846-847 867 961-962'
      + ' 978-980 983 1021 1035 1044 1051-1052 1059 1072-1073 1088-1094 1108 1112 1120-1121 1170 1186-1189 1191-1192'
      + ' 1195 1197-1202 1207 1238-1239 1256 1294 1470 1495 1549-1551 1559-1565 1571-1572 1579 1581-1583 1586-1589'
      + ' 1591-1601',
  ],
  mp_cairo: [
    '0-2 6 9-13 22-23 25-48 50-53 55-56',
    '0 124',
    '0 13 21 24-25 33 340-341 366 373 621 628',
    '0 4-5 13 18-19 39-42 99-105 217-219 231 245 254 258-259 281 317 341 444-449 481-484 494 496 510 531 558 636'
      + ' 652-653 667 693-694 701-703 719-721 723-725 742-744 771 842-844 847-856 859-862 878-879 883 886-887 895-897'
      + ' 903 905 913-914 917 920-921 925 1035 1044 1170 1471 1601 1614-1622',
  ],
  mp_cosmodrome: [
    '0-1 6 9-13 22-24 26-33 35-57',
    '0 103',
    '0 9 24 26-28 46 114 366 374 621',
    '0 4-5 13 18-19 39-42 217 219 231 235-236 245 248-249 254 256-257 259 268-269 272-275 281 295-296 306 317-318'
      + ' 320-321 336-338 353-356 363-367 537 549 559 667 672 690-692 710-711 713 725-726 740-742 747-748 841 852-853'
      + ' 867 876-877 883 895-898 932-933 937-938 942-943 945-946 951 956 961-962 964-965 972 976 983 988 993-998'
      + ' 1034-1035 1045-1046 1048 1051-1056 1060 1062-1065 1069 1071-1073 1193 1306 1312 1383 1495 1518-1519 1593'
      + ' 1601 1626-1628 1635-1639',
  ],
  mp_cracked: [
    '0-2 6 9-14 22-23 26-33 35-48 50-53 55-57',
    '0 149',
    '0 19-20 36-37 40 43 49-50 366 371-372 621',
    '0 4-5 13 18-19 39-42 99-105 217 219 231 236 245 254-256 259-261 265-269 271-275 295-296 307-310 498 509-510'
      + ' 516 518-520 531 537 540 547 553 557 559-561 637 643 663-668 672 701 709 720-721 724-727 740-741 748 771'
      + ' 841-842 851-853 855-856 860-864 867 879-880 883 886-889 893-896 900-903 907-908 912-913 1032 1037 1045 1051'
      + ' 1054 1181-1182 1233-1234 1242-1243 1254 1257-1261 1276 1279-1280 1290-1292 1302 1304-1306 1318 1519-1520'
      + ' 1527 1536-1537 1541 1598 1601 1622 1640-1641 1646-1652',
  ],
  mp_crisis: [
    '0-2 6-7 9-14 22-23 25-58',
    '0 68 76',
    '0-1 9 20 22 366 374 621',
    '0 4-5 13 18-19 39-42 217-219 231 235-236 245 248-249 254 256 259 281 306-307 310 341 448-449 456-457 463-466'
      + ' 477-484 495-496 498 505-506 510 514 519-520 522 531 546 554-556 560-561 636-637 642-643 667 693-696 698'
      + ' 704-705 748 771 776-777 789 842-844 849 852-853 857-859 864 867-871 876-878 880-881 883-886 892 897 904 906'
      + ' 923 927 932-933 936-938 956 963-964 983 988 1035 1044-1045 1056-1057 1067 1069 1072-1073 1115-1116 1170'
      + ' 1253-1254 1263-1264 1284 1294 1306 1517-1518 1520 1537 1543 1608 1623-1624 1661-1672 1675-1676 1678-1680'
      + ' 1682-1683',
  ],
  mp_duga: [
    '0-3 7 9-14 23-33 35-59',
    '0 103',
    '0 22 42 366 374 621',
    '0 4-5 13 18-19 39-42 217 219 245 248-249 254 256 259-261 341 380-383 388-389 391-392 412-413 427-435 494 520'
      + ' 559 667 725-727 747-748 751 771 845-848 859 867 881-882 904 906 910 923 932-933 940 972 978-979 983 988'
      + ' 991-992 1035 1044 1051-1052 1056 1064-1065 1072 1088-1089 1093-1094 1097-1098 1167 1170 1179 1186-1187'
      + ' 1189-1190 1197 1200 1256 1294 1478 1549-1551 1567 1571 1587-1588 1592-1593 1619 1623-1624 1631 1636 1639'
      + ' 1648-1649 1660 1671 1674 1680 1685-1686 1689-1695 1697-1710',
  ],
  mp_firingrange: [
    '0-1 3 7 9-14 22-23 25-33 35-59',
    '0 124',
    '0 22 24-25 28-29 366 373 621',
    '0 4-5 13 18-19 39-42 217-219 231 235-236 254-256 258-259 341 462 473 478-484 494 496-499 510 519-520 531'
      + ' 536-537 540-541 557-561 576-579 601 672 688 690-693 704-705 713 741 745 747 755 771-772 780 841 844 867-869'
      + ' 876-878 886-887 889 894-895 898 917-918 956 962 976 983 1044 1049 1065-1066 1074 1187-1188 1195 1208'
      + ' 1265-1266 1276 1280 1284 1291-1292 1299 1303 1305-1306 1308 1406-1408 1411-1412 1415 1442 1465 1470-1471'
      + ' 1478 1527 1574-1575 1595-1596 1600-1601 1635 1638-1639 1652 1673-1675 1711 1713 1719-1728',
  ],
  mp_hanoi: [
    '0-1 3 7 9-13 22-23 26-33 35-60',
    '0 149',
    '0 12 21-22 29 48-49 366 371-372 621',
    '0 4-5 13 18-19 39-42 217 219 231 235-236 245 254 259 265-269 271-275 292 295-296 302-305 307-310 494-495 505'
      + ' 509-510 512 516 527 531 537 540 558 636-637 642-643 661 666-667 669 688 693-696 704-707 720-721 726 746-748'
      + ' 771 789 841-842 849-853 857-860 865-866 869-870 873-874 880 883 886-889 891-896 907-908 912-913 956 1035'
      + ' 1069 1193-1194 1237 1284 1302 1306 1313 1517 1519-1520 1541-1543 1601 1608 1621 1648-1649 1672 1729-1730'
      + ' 1733-1734 1742-1746 1749',
  ],
  mp_havoc: [
    '0-1 3-4 7 9-13 22-23 26-32 35-36 38 40-42 44-48 50-52 54-60',
    '0 90',
    '0 10-13 26-27 48-49 366 372-373 621',
    '0 4-5 13 18-19 39-42 99-102 217-219 231 245 254 256 279-281 286-289 292 302-305 307-310 494-497 504-505 507'
      + ' 510-512 516-517 519-520 522-525 531-537 540-541 547 551 554-556 558 561-562 566-567 578-582 633-634 637'
      + ' 640-641 643 654-657 659-660 662 666-669 688 693 697-698 745 849-850 862-863 875-876 886-887 1067 1242-1243'
      + ' 1256 1275 1475 1480-1481 1517 1601 1609 1648-1649 1752-1753 1757-1770',
  ],
  mp_mountain: [
    '0-1 4 7 9-14 22-33 35 37-47 49-61',
    '0 103',
    '0 29-30 33 37-38 53 66-67 366 374 621',
    '0 4-5 13 18-19 39-42 99-102 217 219 235 245 248 254 256 259 341 380-383 388-389 391-392 412-413 431-435 494'
      + ' 636 672 726 741 747 771-772 841-842 845-846 849 867 939-940 942-943 968-969 1042 1044 1051-1053 1057-1060'
      + ' 1069 1087-1090 1093-1094 1101 1107-1108 1111 1122 1167 1177-1178 1193 1195 1205-1209 1237 1311 1442 1470'
      + ' 1501 1540 1549-1552 1559-1562 1567-1569 1575-1577 1584-1586 1588-1589 1595 1597-1599 1601 1674 1686'
      + ' 1699-1700 1721-1723 1776-1783',
  ],
  mp_nuked: [
    '0-1 5 8-13 22-42 45-61',
    '0 61',
    '0 24-25 366 621-622 643 645 654',
    '0 4-5 39-41 217 235-236 245 249-250 254-256 259 363-367 371-372 645 649-650 691-692 747 770-772 782-783'
      + ' 844-845 868-869 903 968-969 976 983 1044 1048-1050 1059-1060 1239 1265-1266 1272 1276-1277 1280 1299 1305'
      + ' 1308 1347-1348 1384-1387 1445 1525 1626 1638-1639 1704 1721 1783-1786 1790-1791 1798-1805',
  ],
  mp_radiation: [
    '0-1 5 8-14 22-24 26-33 35-59 61-62',
    '0 138',
    '0 21-22 28-29 40 47 52 366 372 621 672-673',
    '0 4-5 13 18-19 39-42 145-147 153 217-219 231 235-236 245 248-250 254 256 259 326-328 330-332 341 345-349'
      + ' 360-363 368-369 375-376 495 498 503 544 559 667 672 689-692 695 703-704 726 740 746-748 751 771-772 780'
      + ' 852-853 860-861 866-869 876-877 895-897 918-919 938 956 958 961-962 968-969 983 1044-1048 1051-1052 1056'
      + ' 1058-1060 1062-1067 1072 1074 1109 1120-1121 1134 1170 1193 1195 1208 1264-1265 1280 1294 1352 1442 1470'
      + ' 1472 1495 1499 1532-1533 1537 1556-1557 1594-1595 1601 1627-1628 1630 1633-1638 1653 1660-1661 1672'
      + ' 1697-1698 1722-1723 1727-1728 1808-1809 1811-1816',
  ],
  mp_russianbase: [
    '0-1 5-6 8-14 23-28 30-62',
    '0 103',
    '0 22 28 43-45 47 366 374 621',
    '0 4-5 13 18-19 39-42 217-219 235-236 245 254 259 341 380-384 388-389 391-392 431-435 494 498 695 720 726'
      + ' 740-741 746 772 841 860-861 865-867 896 898-899 912-913 918-919 943 951 968-969 972 980 991-992 1021 1044'
      + ' 1051-1054 1059 1088-1094 1109 1207 1237 1256 1301 1305-1306 1495 1550-1551 1559-1560 1563-1565 1569-1570'
      + ' 1586 1592-1594 1598-1601 1637-1638 1648-1649 1694-1695 1699-1702 1748-1749 1778 1813 1816-1817 1830'
      + ' 1832-1838',
  ],
  mp_villa: [
    '0-1 6 9-13 22-23 25-33 35-39 41-52 54-63',
    '0 68 76',
    '0-1 15 19 22 24-25 33 36 366 374 621',
    '0 4-5 13 18-19 39-42 99-105 217-219 231 235-236 254 259-261 281 341 448-449 456-457 463-466 478-484 494'
      + ' 496-498 504 510-511 517 531 535 541 555-556 558 561 569 636 663-664 688 690-692 696 698-700 704-705 707-708'
      + ' 710 720-721 725-727 745 771 776-777 841 845-850 852-853 859-861 866-869 876-877 880 883-891 899-900 923'
      + ' 926-927 983 1044 1069 1187-1188 1264-1265 1276-1277 1280 1495 1607-1608 1621-1622 1646 1670 1673-1677'
      + ' 1679-1680 1703 1720-1721 1744 1765-1766 1790-1791 1842-1847',
  ],
  zombie_pentagon: [
    '0-1 9-14 22-23 25-71',
    '0 272 277',
    '0 59 610-611',
    '0 5 41 136 205 208 211 215-216 226-233 235-239 244-249 251 254-259 261 495 519-520 528 549 551-553 559 562'
      + ' 565 567-568 637 658 667 696 703-704 726 747-748 758 771 777-779 781 842 853-854 866-867 890 903 905 918-919'
      + ' 923 938-943 957 964-965 976-977 980-983 986-988 999 1026 1038-1041 1044 1050-1053 1059-1061 1067 1069-1073'
      + ' 1087 1104 1115-1116 1120-1121 1158 1169 1180-1182 1193 1198 1207 1243 1263-1265 1267-1268 1272-1274 1280'
      + ' 1292 1302-1304 1307-1308 1311 1317 1343-1352 1354 1357-1363 1366-1367 1379 1382-1388 1440 1464 1466 1482'
      + ' 1497 1502 1522-1523 1559 1586 1591 1594-1597 1628 1645 1652 1674 1687 1690 1694-1695 1721 1726 1780'
      + ' 1786-1788 1791-1792 1802-1804 1843 1846-1854 1872-1873 1880-1882 1884-1892 1911 1956 1969 1971-1975 2039'
      + ' 2116 2155 2161-2165 2169-2170 2176-2178 2180-2182 2184',
  ],
  zombie_theater: [
    '0-1 9-14 22-23 26-33 35-64 66-72',
    '0 353',
    '0 23 151-152 610-611',
    '0 5 41 136 226-228 231-233 239 247-248 251 254-256 258-260 292 302-305 519-520 547 557-559 571-572 652-653'
      + ' 667 672 687-689 700 719 725-727 740 742 745 749 757 771 778-779 782-783 841-842 845-846 852-860 866 876'
      + ' 883-884 890-891 901-902 918-919 926-927 940 964 966 983 988 1026 1035 1037 1045 1055-1056 1058-1059 1070'
      + ' 1072-1073 1088 1105 1109 1115-1116 1121 1169-1170 1179-1182 1188 1193 1198 1237 1249 1251-1252 1255'
      + ' 1263-1264 1292 1317-1318 1345 1354 1361 1383 1390-1391 1482 1499 1503 1518-1520 1526-1527 1532-1533'
      + ' 1539-1540 1542-1543 1548 1613-1614 1618 1622 1625 1648 1653 1689 1729 1813-1814 1843 1845-1846 1854-1855'
      + ' 1889 1891-1892 1911 1951 1965 1967-1968 1973 2002 2042 2075 2081 2095 2155-2156 2161-2162 2164-2167'
      + ' 2176-2178 2180-2182 2184 2195-2200 2202 2204-2213',
  ],
  zombietron: [
    '0-1 9-14 22-24 26-33 35-72',
    '0',
    '0 22 601-602',
    '0 5-8 13 21 41 50-51 105-112 136 231 234-236 248 254-256 267-269 313 354-356 494-498 504 509-511 516-517'
      + ' 519-520 527 529 531 535-537 541-542 557 559-560 569-571 598 637 643 651-653 658 661-663 667-668 687 696-697'
      + ' 726 740-741 745 756 771-772 789 841-842 847-848 852-853 857 866-867 870 875-876 894-895 903 906 918-919 926'
      + ' 932-933 943 956 962 979-980 1017-1018 1022 1035 1042 1049 1051-1053 1056 1065-1066 1069 1088-1091 1115-1116'
      + ' 1120-1121 1123 1177-1180 1182 1189-1190 1192-1193 1197 1203-1204 1233-1234 1241-1243 1275 1389 1417'
      + ' 1468-1469 1478 1497 1505 1507 1513 1515 1518-1525 1527-1528 1533 1551-1552 1579 1592-1593 1627-1628'
      + ' 1636-1639 1671-1672 1696-1697 1707 1721 1747 1754 1762-1763 1770-1771 1804 1833 1838 1919-1920 1983'
      + ' 1997-1998 2002 2059 2075 2082-2083 2162-2169 2176-2177 2197-2198 2218-2227 2232-2233 2235-2237',
  ],
};

const expand = (ranges) => ranges.split(' ').flatMap((range) => {
  const [first, last = first] = range.split('-').map(Number);
  return Array.from({ length: last - first + 1 }, (_, i) => first + i);
});

// Without its own list the game still loads the rest of that map itself.
export const knowsMap = (map) => Object.hasOwn(MAP_PARTS, map);

export const knows = (mode, map) => (mode === 'mp' && /^mp_[a-z]+$/.test(map || ''))
  || (mode === 'zm' && map?.startsWith('zombie') && knowsMap(map));

export const nameOf = (sha256, start, length) => `https://bo1-range-cache.local/${encodeURIComponent(sha256)}/${start}-${length}`;

export function readName(url) {
  const [, sha256, , length] = /^https:\/\/bo1-range-cache\.local\/([^/]+)\/(\d+)-(\d+)$/.exec(url) || [];
  return sha256 ? { sha256, length: Number(length) } : null;
}

export const bytesOf = (names) => names.reduce((sum, name) => sum + (readName(name)?.length || 0), 0);

// manifests: { game: [{ path, size, sha256 }], update: [...] }
export function partsFor(manifests, mode, map) {
  if (!knows(mode, map)) return [];
  const wanted = [
    ...mapFiles(mode, map),
    ...(knowsMap(map) ? MAP_PARTS[map] : NEW_MAP).map((ranges, i) => ['game', BIG_FILES[i], ranges]),
  ];
  const files = wanted.map(([area, path]) => manifests[area]?.find((f) => f.path === path && f.sha256));
  if (!files.every(Boolean)) return [];
  return wanted.flatMap(([area, path, ranges], at) => {
    const file = files[at];
    const count = Math.ceil(file.size / PART_BYTES);
    const indexes = ranges ? expand(ranges).filter((i) => i < count) : Array.from({ length: count }, (_, i) => i);
    return indexes.map((i) => {
      const start = i * PART_BYTES;
      const length = Math.min(PART_BYTES, file.size - start);
      return { area, path, sha256: file.sha256, start, length, total: file.size, name: nameOf(file.sha256, start, length) };
    });
  });
}

// Oldest download first, files from an earlier version of the game before that, and never a part this map needs.
export function partsToDrop(names, parts, manifests, limit = KEEP_BYTES) {
  const needed = new Set(parts.map((p) => p.name));
  const current = new Set(Object.values(manifests).flat().map((f) => f.sha256));
  const kept = names.map((name) => ({ name, ...readName(name) })).filter((p) => p.sha256);
  const have = new Set(names);
  let bytes = kept.reduce((sum, p) => sum + p.length, 0)
    + parts.reduce((sum, p) => sum + (have.has(p.name) ? 0 : p.length), 0);
  const spare = kept.filter((p) => !needed.has(p.name));
  const drop = [];
  for (const part of [...spare.filter((p) => !current.has(p.sha256)), ...spare.filter((p) => current.has(p.sha256))]) {
    if (bytes <= limit) break;
    drop.push(part.name);
    bytes -= part.length;
  }
  return drop;
}

const PART_NAME = /^https:\/\/bo1-range-cache\.local\/([^/]+)\/\d+-\d+$/;

async function listFiles(base, headers, signal) {
  const reply = await fetch(`${base.replace(/\/*$/, '/')}manifest.json`, { signal, headers, credentials: 'omit' });
  return reply.ok ? (await reply.json()).files || [] : null;
}

// Removes the parts of files that are in neither list any more. Without both lists nothing goes, because a part in use
// would then look old.
export async function pruneParts({ token, gameUrl, updateUrl }) {
  if (typeof caches === 'undefined' || !token || !gameUrl || !updateUrl) return 0;
  const headers = { 'X-Cozy-Fridge-Token': token };
  const lists = await Promise.all([gameUrl, updateUrl].map((base) => listFiles(base, headers)));
  if (!lists.every((files) => files?.length && files.every(({ sha256 }) => sha256))) return 0;
  const current = new Set(lists.flat().map(({ sha256 }) => encodeURIComponent(sha256)));
  const store = await caches.open(STORE);
  const old = (await store.keys()).filter(({ url }) => {
    const part = PART_NAME.exec(url);
    return part && !current.has(part[1]);
  });
  for (const { url } of old) await store.delete(url);
  return old.length;
}

const SOLO_PREFETCH_AT_ONCE = 4;
const SOLO_PREFETCH_SPARE_BYTES = 200e6;
const REFUSED = new Set([401, 403, 429]);
const SOLO_MAP_RE = /^zombie[a-z0-9_]{1,25}$/;

// Critical boot + zone files a solo Zombies player reads before gameplay, ahead of frontend.ff and scenery pictures.
export function soloBootParts(manifests, map, { skipIntro = false } = {}) {
  if (!SOLO_MAP_RE.test(map || '')) return [];
  const wanted = [
    ['game', 'default.xex'],
    ['update', 'default.xexp'],
    ['update', 'patch.ff'],
    ['game', 'code_post_gfx.ff'],
    ['game', 'snd_dev.english.pak'],
    ['game', 'snd_dev.all.pak'],
    ...(map === 'zombietron' ? [] : [['update', 'img_patch.pak', '0-1'], ['update', 'common_zombie_patch.ff'], ['game', 'common_zombie.ff']]),
    ['update', `${map}_patch.ff`],
    ['game', `${map}.ff`],
    ['game', `${map}_load.bik`, ...(skipIntro ? ['0-1'] : [])],
    ...(knowsMap(map) ? MAP_PARTS[map] : NEW_MAP).slice(0, 3).map((ranges, i) => ['game', BIG_FILES[i], ranges]),
  ];
  const out = [];
  for (const [area, path, ranges] of wanted) {
    const file = manifests[area]?.find((f) => f.path === path && f.sha256);
    if (!file) continue;
    const count = Math.ceil(file.size / PART_BYTES);
    const indexes = ranges ? expand(ranges).filter((i) => i < count) : Array.from({ length: count }, (_, i) => i);
    for (const i of indexes) {
      const start = i * PART_BYTES;
      const length = Math.min(PART_BYTES, file.size - start);
      out.push({ area, path, sha256: file.sha256, start, length, total: file.size, name: nameOf(file.sha256, start, length) });
    }
  }
  return out;
}

// Prefetches missing solo boot + map blocks into the game's own Range Cache API store during WASM compile.
async function fetchSoloParts(
  { token, map, skipIntro = false, gameUrl = '/arcade/bo1/fridge/game/', updateUrl = '/arcade/bo1/fridge/update/' },
  signal,
) {
  const nav = typeof navigator !== 'undefined' ? navigator : null;
  if (typeof caches === 'undefined' || !token || !SOLO_MAP_RE.test(map || '')) return { total: 0, fetched: 0 };
  if (nav?.userAgentData?.mobile || nav?.connection?.saveData || nav?.connection?.type === 'cellular') return { total: 0, fetched: 0 };
  const baseFor = (url) => (url.endsWith('/') ? url : `${url}/`);
  const bases = { game: baseFor(gameUrl), update: baseFor(updateUrl) };
  const headers = { 'X-Cozy-Fridge-Token': token };
  const [game, update] = await Promise.all([
    listFiles(bases.game, headers, signal).then((files) => files || []),
    listFiles(bases.update, headers, signal).then((files) => files || [], () => []),
  ]);
  const parts = soloBootParts({ game, update }, map, { skipIntro });
  if (!parts.length || signal?.aborted) return { total: 0, fetched: 0 };
  const store = await caches.open(STORE);
  const have = new Set((await store.keys()).map((request) => request.url));
  const missing = parts.filter((part) => !have.has(part.name));
  if (!missing.length || signal?.aborted) return { total: parts.length, fetched: 0 };
  if (nav?.storage?.estimate) {
    const { quota = Infinity, usage = 0 } = await nav.storage.estimate();
    const missingBytes = missing.reduce((sum, part) => sum + part.length, 0);
    if (quota - usage < missingBytes + SOLO_PREFETCH_SPARE_BYTES) return { total: parts.length, fetched: 0 };
  }
  const queue = [...missing];
  let fetched = 0;
  let stopped = false;
  await Promise.all(Array.from({ length: SOLO_PREFETCH_AT_ONCE }, async () => {
    for (let part = queue.shift(); part && !stopped && !signal?.aborted; part = queue.shift()) {
      // The game stores what it reads itself.
      if (await store.match(part.name)) continue;
      const encoded = part.path.split('/').map(encodeURIComponent).join('/');
      const reply = await fetch(`${bases[part.area]}${encoded}`, {
        signal,
        credentials: 'omit',
        headers: { ...headers, Range: `bytes=${part.start}-${part.start + part.length - 1}` },
      }).catch(() => null);
      if (reply && REFUSED.has(reply.status)) stopped = true;
      if (!reply || reply.status !== 206) continue;
      const bytes = await reply.arrayBuffer().catch(() => null);
      const tag = (reply.headers.get('ETag') || '').replace(/^W\//, '').replaceAll('"', '');
      if (!bytes || bytes.byteLength !== part.length || tag !== part.sha256) continue;
      try {
        await store.put(part.name, new Response(bytes, {
          headers: { 'Content-Type': 'application/octet-stream', 'X-Total-Size': String(part.total) },
        }));
        fetched += 1;
      } catch {
        stopped = true;
      }
    }
  }));
  return { total: parts.length, fetched };
}

// One tab at a time, since they all fill the same store.
export function prefetchSoloParts(options, signal) {
  const locks = typeof navigator === 'undefined' ? null : navigator.locks;
  if (!locks) return fetchSoloParts(options, signal);
  return locks.request('cozy-bo1-prefetch', { ifAvailable: true }, (lock) => (lock ? fetchSoloParts(options, signal) : { total: 0, fetched: 0 }));
}

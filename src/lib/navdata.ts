/**
 * The two flight-computer files, `/api/navdata/*`.
 *
 * **This is safety-critical output** (AGENTS.md rule 9). Pilots load it into
 * their instruments, so it is not a place to improve on the original: the goal
 * is bytes identical to what Drupal served. No gate checks that any more: after
 * a change here, diff both built files against the live ones by hand
 * (docs/verifying-changes.md).
 *
 * Every decision below was read off `NavdataController.php` and
 * `views.view.flight_data.yml` in the Drupal repo, not inferred from the output:
 *
 *  - **Which features go in each file** is decided by the view, not by the type
 *    table. Waypoints take everything except `poi`; airspace everything except
 *    `obstacle`. A feature then contributes only if it has the geometry that
 *    file is made of, which is why the counts are 29 and 13 rather than 33 and
 *    14. The obstacle is a bare line, so it has no point and no polygon.
 *  - **Both files sort by name**, ascending, inherited from the view's default
 *    display.
 *  - **PHP's `%f` rounds; its `(int)` cast truncates.** Reproduced exactly:
 *    `toFixed` rounds the same way, and `Math.trunc` matches the cast. The
 *    difference is visible in the data: Bagnolo's longitude is 18.1395 minutes
 *    to the eye, but 18.139499999999984 as a double, so it renders `18.139` and
 *    not `18.140`.
 */
import { FEATURE_TYPES, type FeatureType } from './featureTypes';

/** One feature, reduced to what these two files need. */
export interface NavFeature {
  name: string;
  type: FeatureType;
  point?: { lat: number; lon: number };
  shape?: { discriminant: 'polygon' | 'line'; value: [number, number][] };
  /** Obstacles only: top of the danger strip, in feet above ground. */
  ceilingFt?: number;
}

/** Metres kept clear on each side of a cable, and beyond both its ends. */
const CABLE_MARGIN = 50;

/**
 * A cable as a closed strip, because OpenAir draws areas and has no line.
 *
 * Flat-earth metres around the first point: over a few kilometres the error is
 * centimetres. Corners are mitred, so the strip is never narrower than the
 * margin where the cable bends.
 */
export function cableStrip(
  line: [number, number][],
  margin = CABLE_MARGIN,
): [number, number][] {
  const [lon0, lat0] = line[0];
  const perLat = 111_195;
  const perLon = perLat * Math.cos((lat0 * Math.PI) / 180);
  const points = line.map(([lon, lat]) => [
    (lon - lon0) * perLon,
    (lat - lat0) * perLat,
  ]);

  const directions = points.slice(1).map(([x, y], i) => {
    const [dx, dy] = [x - points[i][0], y - points[i][1]];
    const length = Math.hypot(dx, dy);
    return [dx / length, dy / length];
  });

  const left: [number, number][] = [];
  const right: [number, number][] = [];
  points.forEach(([x, y], i) => {
    const before = directions[Math.max(i - 1, 0)];
    const after = directions[Math.min(i, directions.length - 1)];
    // Push the two ends outwards, along the cable.
    const along = i === 0 ? -margin : i === points.length - 1 ? margin : 0;
    const [cx, cy] = [x + after[0] * along, y + after[1] * along];
    // The mitre: the bisecting normal, lengthened by the cosine of half the turn.
    const [nx, ny] = [-(before[1] + after[1]), before[0] + after[0]];
    const scale = (2 * margin) / (nx * nx + ny * ny);
    const toDegrees = (px: number, py: number): [number, number] => [
      lon0 + px / perLon,
      lat0 + py / perLat,
    ];
    left.push(toDegrees(cx + nx * scale, cy + ny * scale));
    right.push(toDegrees(cx - nx * scale, cy - ny * scale));
  });

  return [...left, ...right.reverse(), left[0]];
}

/**
 * Decimal degrees as CUP `DDMM.mmm` / `DDDMM.mmm`.
 *
 * PHP: `sprintf('%02d%06.3f%s')`. The `%06` is a zero-padded width of six
 * covering the whole `MM.mmm`, so nine minutes is `09.000` and never `9.000`.
 */
export function toCupCoordinate(degrees: number, isLongitude: boolean): string {
  const hemisphere = isLongitude
    ? degrees >= 0
      ? 'E'
      : 'W'
    : degrees >= 0
      ? 'N'
      : 'S';
  const absolute = Math.abs(degrees);
  const wholeDegrees = Math.trunc(absolute);
  const minutes = (absolute - wholeDegrees) * 60;

  return (
    String(wholeDegrees).padStart(isLongitude ? 3 : 2, '0') +
    minutes.toFixed(3).padStart(6, '0') +
    hemisphere
  );
}

/**
 * Decimal degrees as OpenAir `DD:MM:SS.SS N` / `DDD:MM:SS.SS E`.
 *
 * PHP: `sprintf('%02d:%02d:%05.2f %s')`. Minutes are truncated before seconds
 * are taken from the remainder, so the rounding only ever happens once, in the
 * seconds.
 */
export function toDms(degrees: number, isLongitude: boolean): string {
  const hemisphere = isLongitude
    ? degrees >= 0
      ? 'E'
      : 'W'
    : degrees >= 0
      ? 'N'
      : 'S';
  const absolute = Math.abs(degrees);
  const wholeDegrees = Math.trunc(absolute);
  const rawMinutes = (absolute - wholeDegrees) * 60;
  const minutes = Math.trunc(rawMinutes);
  const seconds = (rawMinutes - minutes) * 60;

  return [
    String(wholeDegrees).padStart(isLongitude ? 3 : 2, '0'),
    String(minutes).padStart(2, '0'),
    `${seconds.toFixed(2).padStart(5, '0')} ${hemisphere}`,
  ].join(':');
}

/** Name ascending, as the view ordered it. */
function byName(a: NavFeature, b: NavFeature): number {
  return a.name.localeCompare(b.name, 'it');
}

/**
 * `ventorelativo-waypoints.cup`: everything but points of interest, provided
 * it has a point.
 *
 * The empty columns are not padding: a CUP row is twelve fields, and readers
 * position by comma. `code`, `elev`, `rwdir`, `rwlen`, `rwwidth`, `freq` and
 * `desc` were empty in the Drupal output and stay empty here.
 */
export function buildCup(features: NavFeature[]): string {
  const rows = features
    .filter((feature) => feature.type !== 'poi' && feature.point)
    .sort(byName)
    .map((feature) => {
      const { lat, lon } = feature.point!;
      // A quote inside a CUP name is escaped by doubling it, as in CSV.
      const name = feature.name.replace(/"/g, '""');
      const style = FEATURE_TYPES[feature.type].cupStyle;

      return `"${name}",,IT,${toCupCoordinate(lat, false)},${toCupCoordinate(lon, true)},,${style},,,,,`;
    });

  return (
    [
      'name,code,country,lat,lon,elev,style,rwdir,rwlen,rwwidth,freq,desc',
      ...rows,
    ].join('\n') + '\n'
  );
}

/**
 * `ventorelativo-airspace.txt`: the landing zones, and the cables as danger
 * strips.
 *
 * Drupal left obstacles out; the club asked for them on 2026-12-30. Each one
 * carries its own ceiling, because the landings' 100ft would tell a pilot that
 * the air at the height of a cable across a valley is clear.
 *
 * `generated` is the only line that varies between builds, and the only line
 * a comparison with the live file should show unless a feature changed.
 */
export function buildOpenAir(features: NavFeature[], generated: Date): string {
  const lines = [
    '* Ventorelativo - zone di volo (OpenAir)',
    `* Generated: ${generated.toISOString().slice(0, 10)}`,
    '',
  ];

  for (const feature of features
    .filter((feature) =>
      feature.type === 'obstacle'
        ? feature.shape?.discriminant === 'line'
        : feature.shape?.discriminant === 'polygon',
    )
    .sort(byName)) {
    const isCable = feature.type === 'obstacle';
    if (isCable && !feature.ceilingFt) {
      throw new Error(`${feature.name}: an obstacle needs ceilingFt to be exported`);
    }
    lines.push(
      `AC ${FEATURE_TYPES[feature.type].openAirClass}`,
      // Instruments are not browsers: the emoji in a hazard's name stays on the map.
      `AN ${isCable ? feature.name.replace(/[^\x20-\x7e\u00c0-\u00ff]/g, '').trim() : feature.name}`,
      'AL SFC',
      // Surface to 100ft above ground: a landing zone, not controlled airspace.
      `AH ${isCable ? feature.ceilingFt : 100}ft AGL`,
    );
    const ring = isCable ? cableStrip(feature.shape!.value) : feature.shape!.value;
    for (const [lon, lat] of ring) {
      lines.push(`DP ${toDms(lat, false)} ${toDms(lon, true)}`);
    }
    // Blank line after each block. The last one supplies the file's final
    // newline through the join, which is why nothing is appended below.
    lines.push('');
  }

  return lines.join('\n');
}

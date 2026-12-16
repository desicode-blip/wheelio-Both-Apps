"""Geohash ranges compatible with the existing GeoFire Firestore index.

The numeric precision constants follow Firebase's MIT-licensed GeoFire Common.
"""

import math

_ALPHABET = "0123456789bcdefghjkmnpqrstuvwxyz"


def encode(latitude: float, longitude: float, precision: int) -> str:
    bounds = [[-180, 180], [-90, 90]]
    values = [longitude, latitude]
    characters = []
    code = 0
    for offset in range(5 * precision):
        axis = offset % 2
        midpoint = sum(bounds[axis]) / 2
        above = values[axis] > midpoint
        bounds[axis][0 if above else 1] = midpoint
        code = code * 2 + int(above)
        if offset % 5 == 4:
            characters.append(_ALPHABET[code])
            code = 0
    return "".join(characters)


def _longitude_span(radius: float, latitude: float) -> float:
    radians = math.radians(latitude)
    metres_per_degree = (math.pi / 180 * 6_378_137 * math.cos(radians)
                         / math.sqrt(1 - 0.00669447819799 * math.sin(radians) ** 2))
    return 360 if metres_per_degree < 1e-12 else min(360, radius / metres_per_degree)


def _wrap_longitude(longitude: float) -> float:
    if -180 <= longitude <= 180:
        return longitude
    return (longitude + 180) % 360 - 180


def query_bounds(position: dict, radius: float) -> list[tuple[str, str]]:
    latitude, longitude = position["latitude"], position["longitude"]
    latitude_delta = radius / 110_574
    north, south = min(90, latitude + latitude_delta), max(-90, latitude - latitude_delta)
    longitude_delta = max(_longitude_span(radius, north), _longitude_span(radius, south))
    longitude_bits = max(1, math.floor(math.log2(360 / longitude_delta))) * 2 - 1
    latitude_bits = math.floor(math.log2(40_007_860 / 2 / radius)) * 2
    bits = max(1, min(latitude_bits, longitude_bits, 110))
    precision = (bits + 4) // 5
    step = 1 << (precision * 5 - bits)
    ranges = {}
    for lat in (latitude, north, south):
        for lon in (longitude, longitude - longitude_delta, longitude + longitude_delta):
            code = encode(lat, _wrap_longitude(lon), precision)
            prefix, last = code[:-1], _ALPHABET.index(code[-1])
            low = last // step * step
            high = low + step
            ranges[(prefix + _ALPHABET[low], prefix + (_ALPHABET[high] if high < 32 else "~"))] = None
    return list(ranges)

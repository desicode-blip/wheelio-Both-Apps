// 6 Dec 2026 (Aman): the Captain sees the customer's booked exact time, and jobs run
// earliest first, nearest first where windows overlap.
import 'package:flutter_test/flutter_test.dart';
import 'package:washkrew_captain/data/store.dart';
import 'package:washkrew_captain/features/v2_job.dart';

class _At {
  _At(this.d);
  final DateTime d;
  DateTime toDate() => d;
}

Map<String, dynamic> _order(String id, DateTime start, DateTime end, double lat, double lng) => {
      'id': id, 'slotStart': _At(start), 'slotEnd': _At(end),
      'coverageLocation': {'latitude': lat, 'longitude': lng},
    };

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  test('only the booked exact window is shown, with its exact start', () {
    final e = JobExtras.fromOrder({
      'startHour': 18, 'endHour': 20,
      'minuteWindows': [{'startMinute': 8 * 60 + 15, 'endMinute': 9 * 60}, {'startMinute': 18 * 60 + 30, 'endMinute': 19 * 60 + 45}],
    });
    expect(e.exactWindows, ['6:30 PM – 7:45 PM']);
    expect(e.startMinute, 18 * 60 + 30);
  });

  test('earliest first; overlapping windows go nearest first', () {
    final s = CaptainStore(), d = DateTime(2026, 12, 6);
    final far = _order('far', d.add(const Duration(hours: 18)), d.add(const Duration(hours: 20)), 17.50, 78.50);
    final near = _order('near', d.add(const Duration(hours: 18, minutes: 30)), d.add(const Duration(hours: 20)), 17.401, 78.401);
    final later = _order('later', d.add(const Duration(hours: 21)), d.add(const Duration(hours: 22)), 17.40, 78.40);
    final route = s.jobRoute([later, far, near], {'latitude': 17.40, 'longitude': 78.40});
    expect(route.map((o) => o['id']), ['near', 'far', 'later']);
    s.dispose();
  });
}

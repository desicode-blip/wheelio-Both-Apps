import 'package:flutter_test/flutter_test.dart';
import 'package:washkrew_customer/data/models.dart';
import 'package:washkrew_customer/data/store.dart';
import 'package:washkrew_firebase/washkrew_firebase.dart';
import 'package:washkrew_purchase_ui/washkrew_purchase_ui.dart';

import '../../packages/washkrew_firebase/test/account_session_fixture.dart';

class UnavailableTeamCheckout extends AccountSessionFixture {
  int attempts = 0;
  @override
  Future<Map<String, dynamic>> startCheckout({
    String? bookingId,
    Map<String, dynamic>? booking,
    List<CheckoutUpload> uploads = const [],
    void Function(String)? onBookingReady,
    void Function(CheckoutStage)? onStage,
  }) async {
    expect(booking?['testBooking'], isTrue);
    attempts++;
    throw const TestBookingUnavailable();
  }
}

void main() {
  test('a rejected team checkout stays retryable without booking a local wash', () async {
    final backend = UnavailableTeamCheckout();
    final store = AppStore(live: backend)..previewUnlockOverride = true;
    try {
      store.draft
        ..type = VehicleType.demoTypes.first
        ..plate = 'TS09AB1234'
        ..place = Place(const Society('soc', 'Home', 'Area', 'City'))
        ..slot = TimeSlot(DateTime(2026,12,2), 8, 10)
        ..serviceLevel = ServiceLevel.premium;
      for (var i = 0; i < 2; i++) {
        await expectLater(store.createOrderAndPay(), throwsA(isA<TestBookingUnavailable>()));
        expect(store.orders, isEmpty);
        expect(store.lastCheckoutTest, isFalse);
      }
      expect(backend.attempts, 2);
    } finally {
      store.dispose();
      await backend.close();
    }
  });
}

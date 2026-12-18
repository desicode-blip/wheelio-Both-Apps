// Captain state uses live Firebase controllers in normal builds and isolated
// authored sample state in explicit demo builds. See docs/BACKEND-HOOKUP.md.

import 'dart:async';
import 'dart:math' as math;
import 'offer_feed.dart';
import 'offline_work.dart';
import 'presence.dart';
import 'evidence_uploads.dart';
import 'job_resume.dart';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/widgets.dart';
import 'package:washkrew_ui/washkrew_ui.dart';
import 'package:washkrew_firebase/washkrew_firebase.dart';
import 'package:washkrew_captain_jobs/washkrew_captain_jobs.dart';
import '../features/monthly_jobs.dart';
import '../features/v2_job.dart';
import 'package:washkrew_referrals/demo_tools.dart';
import 'package:washkrew_service_recovery/demo_tools.dart';

/// Captain app language. Captains pick it on the first screen (W01).
enum Lang { en, hi, te }

/// What the owner booked (mirrors the customer app's wash choices).
enum WashType {
  dryDusting,
  wetOutside,
  wetOutsideDryInside;

  bool get water => this != dryDusting;
  bool get inside => this == wetOutsideDryInside;
}

enum JobStatus { now, next, done }

class Job {
  Job({
    required this.id, required this.plate, required this.type, required this.isBike, required this.pay, required this.tower, required this.floor,
    required this.slot, required this.window, required this.time, this.distance = '600 m', this.status = JobStatus.next, this.reachBy = '8:40 AM',
    this.finishBy = '8:55 AM', this.owner = 'Ananya', this.society = 'My Home Avatar', this.wash = WashType.wetOutside, this.area = 'Narsingi',
    this.windows = const [], this.flexible = false, this.day = 0, this.typedAddress = false, this.pincode = '', this.cancelled = false, this.tripPaid = false,
  });
  final String id;
  final String plate;
  final String type;
  final bool isBike;
  final num pay;
  final String tower;
  final String floor;
  final String slot;
  final String window;
  final String time;
  final String distance;
  JobStatus status;
  final String reachBy;
  final String finishBy;
  final String owner;
  final String society;
  final WashType wash;
  final String area;

  /// The owner picked several windows ("10–12", "16–18"). [window] is the one the plan uses.
  final List<String> windows;

  /// The owner said "any time". The app fits it into the captain's plan ([window] is that choice)
  /// and the job carries a "Flexible" tag.
  final bool flexible;

  /// 0 = today, 1 = tomorrow… Later-day jobs stay in the Jobs tab until their day starts.
  final int day;

  /// The owner typed the address by hand (not from our list of societies).
  final bool typedAddress;
  final String pincode;

  /// The owner cancelled. It stays in the plan, struck through.
  bool cancelled;

  /// Cancelled after the captain set off: they get the trip fee.
  bool tripPaid;

  Job copyWith({JobStatus? status, String? window, String? time, int? day}) => Job(
      id: id, plate: plate, type: type, isBike: isBike, pay: pay, tower: tower, floor: floor, slot: slot, window: window ?? this.window, time: time ?? this.time,
      distance: distance, status: status ?? this.status, reachBy: reachBy, finishBy: finishBy, owner: owner, society: society, wash: wash, area: area,
      windows: windows, flexible: flexible, day: day ?? this.day, typedAddress: typedAddress, pincode: pincode, cancelled: cancelled, tripPaid: tripPaid)..visitTerms = visitTerms..extras = extras;

  /// v2 CP-OFFERS (handoff, 8 Nov): exact net pay for this visit (paise), one-time or
  /// monthly-plan visit. Set by the server's quote once Ajay sends it; null on today's jobs.
  VisitTerms? visitTerms;

  /// v2: the owner's exact windows, service level and plan visit (features/v2_job.dart).
  JobExtras extras = JobExtras.none;

  /// What the owner chose, for cards: exact windows when given, else "8–10",
  /// "10–12, 16–18" or the any-time range.
  String get whenLabel => extras.exactWindows.isNotEmpty ? extras.exactWindows.join(', ') : windows.length > 1 ? windows.join(', ') : window;

  /// "Tower 3 · Floor B2 · Slot 41"
  String get spot => [tower, 'Floor $floor', if (slot.isNotEmpty) 'Slot $slot'].join(' · ');

  /// Full address for the job card.
  String get fullAddress => '$spot, $society, $area, Hyderabad${pincode.isEmpty ? '' : ' $pincode'}';

  /// Distance in km from the "600 m" / "1.2 km" label.
  double get km {
    final n = double.tryParse(distance.replaceAll(RegExp(r'[^0-9.]'), '')) ?? 0;
    return distance.contains('km') ? n : n / 1000;
  }
}

/// Gated societies the captain can choose to work in (sample data).
class Society {
  const Society(this.name, this.area, this.km);
  final String name;
  final String area;
  final double km;

  static const all = [
    Society('My Home Avatar', 'Narsingi', 0.6),
    Society('Lanco Hills', 'Manikonda', 2.1),
    Society('Aparna Sarovar Zenith', 'Nallagandla', 3.2),
    Society('Prestige High Fields', 'Gachibowli', 4.5),
    Society('SMR Vinay Iconia', 'Kondapur', 6.8),
  ];

  /// Demo: where the captain's phone is right now.
  static const current = Society('My Home Avatar', 'Narsingi', 0.6);
  static const places = ['Narsingi', 'Manikonda', 'Nallagandla', 'Gachibowli', 'Kondapur', 'Kokapet', 'Madhapur', 'Financial District'];
}

/// Which jobs the captain wants to be offered.
enum WorkMode { all, radius, societies, place }

enum KycStep { aadhaar, photo, bank, area, training, quiz }

enum KycState { todo, done, problem }

List<Job> sampleQueue() => [
      Job(id: 'j1', plate: 'TS 09 EA 4521', type: 'Hatchback', isBike: false, pay: 116, tower: 'Tower 3', floor: 'B2', slot: '41', window: '8–10', time: '8:30', status: JobStatus.now),
      Job(id: 'j2', plate: 'TS 09 HB 0731', type: 'Scooter', isBike: true, pay: 54, tower: 'Tower 3', floor: 'B1', slot: '', window: '9:30–11:30', time: '9:30'),
      Job(id: 'j3', plate: 'TS 08 GK 2210', type: 'Sedan', isBike: false, pay: 140, tower: 'Tower 1', floor: 'B1', slot: '', window: '6–8', time: '7:40', status: JobStatus.done, society: 'Lanco Hills', area: 'Manikonda'),
      Job(id: 'j4', plate: 'AP 28 BQ 9911', type: 'Scooter', isBike: true, pay: 54, tower: 'Tower 1', floor: 'Open', slot: '', window: '6–8', time: '7:05', status: JobStatus.done, society: 'Lanco Hills', wash: WashType.dryDusting, area: 'Manikonda'),
      // Owner cancelled before the captain set off: struck through in the plan.
      Job(id: 'j5', plate: 'TS 07 GH 5512', type: 'Sedan', isBike: false, pay: 140, tower: 'Tower 4', floor: 'B2', slot: '9', window: '10–12', time: '10:30', cancelled: true),
      // Owner said "any time": fitted next to the other My Home Avatar jobs, tagged Flexible.
      Job(id: 'j6', plate: 'TS 09 KL 7788', type: 'Hatchback', isBike: false, pay: 116, tower: 'Tower 3', floor: 'B2', slot: '18', window: '12–14', time: '12:00', flexible: true),
      // Tomorrow: shows in the Jobs tab only, until tomorrow starts.
      Job(id: 'j7', plate: 'TS 09 MN 4410', type: 'SUV', isBike: false, pay: 140, tower: 'Tower 2', floor: 'B1', slot: '7', window: '8–10', time: '8:00', day: 1, windows: ['8–10', '16–18']),
      // v2 samples: the owner's exact windows and a Premium wash; a monthly-plan visit.
      Job(id: 'j8', plate: 'TS 08 EX 2210', type: 'Sedan', isBike: false, pay: 160, tower: 'Tower 1', floor: 'B1', slot: '12', window: '8–11', time: '8:15', day: 1, wash: WashType.wetOutsideDryInside)
        ..extras = const JobExtras(exactWindows: ['8:15 AM – 10:45 AM', '7 PM – 11 PM'], serviceLevel: 'Premium', vehicleName: 'Hyundai Creta · White · Matte paint', care: [('Matte-safe wash', 'Mild shampoo, no wax or polish. Patted dry, never rubbed.'), ('Edges and lower panels', 'Light paint shows mud: extra care on door edges.'), ('Spot-free finish', 'Final wipe so no water marks dry on the glass.')]),
      Job(id: 'j9', plate: 'TS 09 PL 3003', type: 'Hatchback', isBike: false, pay: 35, tower: 'Tower 3', floor: 'B2', slot: '22', window: '6–8', time: '6:30', day: 1)
        ..extras = const JobExtras(exactWindows: ['6:30 AM – 8 AM'], serviceLevel: 'Basic', planVisit: 3, planVisits: 13),
    ];

/// Other jobs that can ring while an alert is already open (demo).
final offerPool = [
  Job(id: 'o1', plate: 'TS 08 HK 1207', type: 'Hatchback', isBike: false, pay: 116, tower: 'Tower 3', floor: 'B2', slot: '27', window: '8–10', time: '8:40', owner: 'Ravi'),
  Job(id: 'o2', plate: 'TS 07 FK 3390', type: 'SUV', isBike: false, pay: 140, tower: 'Tower 2', floor: 'Open', slot: '12', window: '8–10', time: '8:45', distance: '2.1 km', owner: 'Kiran', society: 'Lanco Hills', wash: WashType.wetOutsideDryInside, area: 'Manikonda'),
  Job(id: 'o3', plate: 'TS 10 MB 6614', type: 'Scooter', isBike: true, pay: 54, tower: 'Tower 5', floor: 'B1', slot: '', window: '8–10', time: '9:10', distance: '3.2 km', owner: 'Sneha', society: 'Aparna Sarovar Zenith', wash: WashType.dryDusting, area: 'Nallagandla'),
  // Any time today; the app picks a window when it's accepted.
  Job(id: 'o4', plate: 'TS 09 PQ 1188', type: 'Hatchback', isBike: false, pay: 116, tower: 'Tower 1', floor: 'B1', slot: '30', window: '6–18', time: '6:00', owner: 'Meera', flexible: true),
  // Address typed by hand by the owner.
  Job(id: 'o5', plate: 'TS 11 RS 2045', type: 'Sedan', isBike: false, pay: 140, tower: 'Block B', floor: 'Ground', slot: '', window: '10–12', time: '10:00', distance: '1.4 km', owner: 'Farhan',
      society: 'Prestige Lakeside', area: 'Kokapet', pincode: '500075', typedAddress: true, windows: ['10–12', '16–18']),
];

/// Two-hour windows the plan is built from.
const planWindows = ['6–8', '8–10', '10–12', '12–14', '14–16', '16–18'];

/// "When I work": one or more time ranges the captain picks with sliders (minutes from
/// midnight, 30-minute steps), e.g. 9:00–10:00 and 13:00–19:00 with a break in between.
/// Only a preference for which jobs ring; the captain still decides on each job.
typedef WorkSlot = (int start, int end);

/// Slider range for working times.
const workDayStart = 4 * 60, workDayEnd = 22 * 60;

/// The server's working windows today (hours). A captain's slots are saved as every window
/// they touch, so he is offered as many jobs as possible ("lump sum", Aman 27 Oct).
const serverWorkWindows = [(6, 10), (10, 14), (14, 18)];

List<(int, int)> serverWindowsFor(List<WorkSlot> slots) => slots.isEmpty
    ? serverWorkWindows
    : [for (final w in serverWorkWindows) if (slots.any((s) => s.$1 < w.$2 * 60 && s.$2 > w.$1 * 60)) w];

/// Sorted, with overlapping or touching ranges merged.
List<WorkSlot> mergeSlots(List<WorkSlot> slots) {
  final sorted = [...slots]..sort((a, b) => a.$1.compareTo(b.$1));
  final out = <WorkSlot>[];
  for (final s in sorted) {
    if (s.$2 <= s.$1) continue;
    if (out.isNotEmpty && s.$1 <= out.last.$2) {
      out.last = (out.last.$1, s.$2 > out.last.$2 ? s.$2 : out.last.$2);
    } else {
      out.add(s);
    }
  }
  return out;
}

/// "9 AM", "1:30 PM".
String fmtClock(int minutes) {
  final h = minutes ~/ 60, m = minutes % 60;
  final h12 = h % 12 == 0 ? 12 : h % 12;
  return '$h12${m == 0 ? '' : ':${m.toString().padLeft(2, '0')}'} ${h < 12 ? 'AM' : 'PM'}';
}

int _hour(String s) => int.tryParse(s.split(':').first) ?? 0;
(int, int) windowHours(String w) {
  final p = w.split('–');
  return p.length == 2 ? (_hour(p[0]), _hour(p[1])) : (0, 24);
}

// MARK: Routes

enum HelpTopic { money, job, rating, app }

/// One route per captain screen ID (W01–W57).
enum N {
  welcome, signUp, otp, steps, aadhaar, selfie, bank, training, video, quiz, quizResult, rules, workSetup, jobAlert, jobMissed,
  goToVehicle, gateProblem, cantFind, ownerCancelled, faceCheck, beforePhotos, camera, photoDark, washing, afterPhotos, aiCheck, uploading,
  jobDone, payoutDetail, payoutHeld, level, probationExtended, refresher, blocked, help, notifications, notificationSettings, changePhone,
  editUPI, noShowCancelled, workArea, ownerNote, helpFlow, gallery, notifyFirst,
  // v2 (ChatGPT handoff, 8 Nov), opened from Me → Preview while previewing.
  referrals, referralScenarios, referralAdmin, payGuide, offerTermsPreview, recurringAssignment,
  // v2 (13 Nov): monthly recurring job alert, and the Find jobs lists (flag = monthly).
  monthlyAlert, openJobs, recurringList,
  recovery, recoveryScenarios, recoveryOwnerPreview, recoveryEarnings,
}

class R {
  const R(this.n, {this.flag = false, this.index = 0, this.topic});
  final N n;

  /// login / problem / unclear / passed / batched / after / late, depending on the screen.
  final bool flag;

  /// Video index or camera side.
  final int index;
  final HelpTopic? topic;
}

class WRouterC extends WRouter<R> {
  /// Index into the gallery while stepping through screens (demo only).
  int? tour;
  Lang? tourLang;

  bool isAt(N n) => last?.n == n;
  void go(N n) => push(R(n));
  void home() {
    path = [];
    tab = 0;
  }

  void setTour(int? i, Lang? l) {
    tour = i;
    tourLang = l;
    notifyListeners();
  }
}

// MARK: Notifications

enum WNotifCategory { jobs, money, level, account }

enum WNotifKind {
  newJob, jobTaken, ownerCancelled, ownerCancelledEarly, gatePassReady, runningLate, slotEnded, noShowPenalty, windowOpen, finishSoon, washApproved, problemReported, payoutSent, upiChanged,
  levelUp, probation, blocked, phoneChanged, vehicleHelpAnswered, applicationReview,
  /// 18 Dec 2026 (Aman): a job was added to, moved on, or taken off a payroll Captain's plan.
  planChanged;

  WNotifCategory get category => switch (this) {
        washApproved || problemReported || payoutSent || upiChanged => WNotifCategory.money,
        levelUp || probation => WNotifCategory.level,
        blocked || phoneChanged || applicationReview => WNotifCategory.account,
        _ => WNotifCategory.jobs,
      };

  WIcon get icon => switch (this) {
        newJob => WIcon.bell,
        jobTaken || runningLate => WIcon.clock,
        windowOpen || finishSoon => WIcon.timer,
        ownerCancelled || ownerCancelledEarly => WIcon.close,
        gatePassReady => WIcon.door,
        vehicleHelpAnswered => WIcon.location,
        slotEnded => WIcon.warning,
        noShowPenalty || blocked => WIcon.ban,
        washApproved => WIcon.check,
        problemReported || phoneChanged => WIcon.lock,
        payoutSent || upiChanged => WIcon.rupee,
        levelUp => WIcon.star,
        probation => WIcon.calendar,
        applicationReview => WIcon.idCard,
        planChanged => WIcon.calendar,
      };

  Tone get tone => switch (this) {
        slotEnded || noShowPenalty || blocked || phoneChanged => Tone.error,
        runningLate || finishSoon || problemReported || probation || jobTaken => Tone.wait,
        washApproved || payoutSent || levelUp || gatePassReady => Tone.ok,
        _ => Tone.info,
      };
}

class WNotif {
  WNotif({required this.id, required this.kind, required this.date, this.jobId, this.payoutId, this.plate = '', this.amount = 0, this.read = false, this.reviewTitle, this.reviewBody, this.change, this.day, this.minute});
  final String? reviewTitle, reviewBody;
  /// planChanged: 'added', 'moved' or 'removed', the job's day and planned minute.
  final String? change, day;
  final int? minute;
  final String id;
  final WNotifKind kind;
  final DateTime date;
  final String? jobId;
  final String? payoutId;
  final String plate;
  final num amount;
  bool read;
}

class WNotifPrefs {
  bool soundOn = true;
  /// 6 Dec (Aman): new-job ringtone: 'loud' (default from sign-up), 'normal' or 'off'.
  String jobAlertSound = 'loud';
  DateTime? mutedUntil;
  bool quietHours = false;
  Set<WNotifCategory> off = {};
  bool get isMuted => mutedUntil != null && mutedUntil!.isAfter(DateTime.now());
  static bool get inQuietHours {
    final h = DateTime.now().hour;
    return h >= 22 || h < 7;
  }
}

// MARK: Store

class CaptainStore extends ChangeNotifier {
  /// [live] is the Firebase backend; null runs the designed sample app.
  CaptainStore({this.live}) {
    if (live != null) _startLive();
  }

  Lang lang = Lang.en;

  // v2 (ChatGPT handoff, 8 Nov): Captain referrals, pay terms, recurring work and
  // "vehicle not found" — preview only (Me → tap WashKrew Captain 7 times). Real jobs and
  // money never use these; Ajay's server replaces the in-memory previews.
  /// v2 (12 Nov, Aman): the handoff features are standard. `previewFeatures` (7 taps on
  /// Me) now only shows the review tools.
  bool get v2Features => liveConfig['v2Features'] != false;
  /// 15 Dec 2026 (Aman): late-minute penalties are LOCKED, not removed. A job that runs a little
  /// late but is done the same day costs the Captain nothing, and the app never mentions a late
  /// fee. Admin turns them back on, exactly as before, with config/operations.latePenalties = true.
  bool get latePenalties => !isLive || liveConfig['latePenalties'] == true;

  /// 13 Nov (Aman): referrals are "Coming soon" on live until the server runs them.
  bool get referralsLive => !isLive || liveConfig['referrals'] == true || previewUnlock;
  /// 14 Nov (Aman): installs on the owner's phone (WASHKREW_PREVIEW_UNLOCK, device builds
  /// only; App Store archives set it false) open features the server can't run yet, on
  /// sample data.
  bool get previewUnlock => isLive && const bool.fromEnvironment('WASHKREW_PREVIEW_UNLOCK');
  bool previewFeatures = false;
  Future<void> loadPreviewFeatures() async {
    final on = await LocalFlags.get('previewFeatures');
    if (on != previewFeatures) set(() => previewFeatures = on);
  }

  Future<void> setPreviewFeatures(bool on) async {
    set(() => previewFeatures = on);
    await LocalFlags.set('previewFeatures', on);
  }

  /// v2 (13 Nov): monthly recurring jobs this Captain has accepted.
  List<MonthlyOffer> myAssignments = [];
  bool get recurringAccepted => myAssignments.isNotEmpty;
  set recurringAccepted(bool v) {
    if (!v) myAssignments = [];
  }

  /// v2 (13 Nov): the monthly job open on the gold alert, and sample ones turned down.
  String? openMonthlyId;

  /// v2 (13 Nov): the accepted assignment open on its detail screen.
  String? openAssignmentId;
  final Set<String> declinedMonthly = {};
  /// Referral code typed at sign-up (preview: kept on this phone, linked after verification).
  String pendingReferralCode = '';
  DemoReferralRepository? _referrals, _customerReferralPreview;
  DemoReferralRepository get referrals => _referrals ??= (DemoReferralRepository(actorId: 'captain_raju')..addListener(changed));
  DemoReferralRepository get customerReferralPreview => _customerReferralPreview ??= DemoReferralRepository(actorId: 'customer_ananya');
  DemoRecoveryRepository? _recovery;
  DemoRecoveryRepository get recovery => _recovery ??= (DemoRecoveryRepository()..addListener(changed));
  bool get recoveryStarted => _recovery != null;
  String phone = '9876543210';
  String name = 'Raju Yadav';
  String upi = 'raju.yadav@ybl';
  double rating = 4.8;

  /// KYC done and approved: can accept jobs.
  bool signedUp = false;

  /// Past the welcome page: browsing the app as a guest.
  bool exploring = false;
  /// 13 Nov (Aman): when nobody is logged in, every launch starts with Language, then the
  /// welcome slides (a guest browsing earlier doesn't skip them). Logged in → Home.
  bool introDone = false;
  /// The saved login has been checked once since launch (until then: a blank start screen,
  /// so Language never flashes before Home).
  bool sessionKnown = false;
  bool _launchWaitOver = false;
  bool get launchDeciding => isLive && !_launchWaitOver && (!sessionKnown || (liveUid.isNotEmpty && !liveLoaded));

  /// Name and number verified with a code (light sign-up).
  bool registered = false;

  /// Go online right after the light sign-up finishes.
  bool onlineAfterSignUp = false;

  /// KYC was started by tapping Accept on a job.
  bool kycFromJob = false;

  /// The "save your spot" nudge was shown once.
  bool nudgeShown = false;

  Map<KycStep, KycState> steps = {};
  int videosWatched = 1;

  bool online = false;
  int levelDay = 2;
  int jobsToday = 6;
  int jobLimit = 8;
  num earnedToday = 1040;
  num approvedToday = 820;
  num waitingToday = 220;

  // Demo switches (Screens gallery)
  bool lowSignal = false;
  bool batchedAlert = false;
  bool lateWash = false;
  bool darkPhoto = false;
  bool aiFlag = true;

  Uint8List? profilePhoto;
  String pendingPhone = '';
  String pendingUPI = '';

  List<WNotif> notifications = [];
  bool notificationsOn = true;
  WNotifPrefs notifPrefs = WNotifPrefs();
  Permission systemPermission = Permission.unknown;
  WNotif? liveBanner;
  String? toast;

  // No-show (accepted but didn't reach / update the job)
  bool noShowDemo = false;
  bool jobLate = false;
  bool slotEnded = false;
  bool noShowCancelled = false;
  String noShowPlate = '';

  List<Job> queue = sampleQueue();

  /// Photos taken for the current job (before / after), 4 sides each.
  Set<int> beforeDone = {};
  Set<int> afterDone = {};

  // Where I work
  WorkMode workMode = WorkMode.all;
  int radiusKm = 3;
  Set<String> chosenSocieties = {};
  String workPlace = 'Narsingi';

  /// "When I work": empty means any time. Only a preference for which jobs ring.
  List<WorkSlot> workSlots = [];
  /// 3 Dec (Aman): days of the week the Captain works, Monday = 1 … Sunday = 7. Empty = not chosen yet (every day).
  Set<int> workDays = {};

  /// "9 AM–10 AM, 1 PM–7 PM" or "Any time".
  String get workSlotsLabel => workSlots.isEmpty
      ? t('Any time', 'कभी भी', 'ఎప్పుడైనా')
      : workSlots.map((s) => '${fmtClock(s.$1)}–${fmtClock(s.$2)}').join(', ');

  /// How many more jobs ring while the alert is open (demo; 0 = single job).
  int extraOffers = 2;

  /// Set when the captain taps edit next to the number on the code screen.
  bool editPhoneRequested = false;

  // Plan clock (demo)
  /// BACKEND: use the real clock. For the demo the day starts at 9:29:20 AM, so the current job
  /// is ~30 min from the end of its window and the next job's window opens in ~40 s.
  final DateTime planRealStart = DateTime.now();
  int planSkipSeconds = 0;
  DateTime get planNow => isLive ? DateTime.now().add(Duration(seconds: planSkipSeconds)) : startOfDay(DateTime.now())
      .add(const Duration(hours: 9, minutes: 29, seconds: 20))
      .add(DateTime.now().difference(planRealStart))
      .add(Duration(seconds: planSkipSeconds));

  /// Plan alerts already sent ("open-j2", "soon-j1", "late-j1").
  Set<String> planAlerts = {};

  /// The owner's voice note was played for the current job.
  bool ownerNoteHeard = false;
  int acceptedToday = 0;
  WTask? _noShowJob;

  void set(VoidCallback f) {
    if(_disposed)return;
    final before = isLive ? jsonEncode(_preferences()) : '';
    f();
    notifyListeners();
    if (isLive && before != jsonEncode(_preferences())) _savePreferences();
  }

  void changed() {if(!_disposed)notifyListeners();}

  String get firstName => name.split(' ').where((p) => p.isNotEmpty).firstOrNull ?? (isLive ? '' : 'Raju');
  bool get canGoOnline => isLive ? signedUp : registered;
  bool get canAccept => signedUp;
  Job get current => (isLive ? queue.where((j) => j.id == _workflowOrderId).firstOrNull : null) ?? queue.where((j) => j.status == JobStatus.now).firstOrNull ?? (isLive ? Job(id:'',plate:'',type:'',isBike:false,pay:0,tower:'',floor:'',slot:'',window:'',time:'',owner:'',society:'',area:'',distance:'',reachBy:'',finishBy:'') : sampleQueue()[0]);
  List<Job> get upNext => queue.where((j) => j.status != JobStatus.done).toList();
  bool get captainAreaEnabled=>isLive&&liveConfig['coveragePolicy']=='captainAreaV1';
  void refreshKycSteps()=>_applySteps();
  bool get hasServiceArea=>liveCaptain['serviceArea']?['center']?['latitude'] is num;
  bool get trainingEnabled => liveConfig['training']?['enabled'] == true ||
      (liveConfig['training']?['enabled'] != false && liveConfig['training']?['required'] == true);
  // 14 Nov (Aman): the serving area comes first (Go online starts with it), then KYC.
  List<KycStep> get onboardingSteps => [if(captainAreaEnabled) KycStep.area,
      KycStep.aadhaar, KycStep.photo, KycStep.bank,
      if(trainingEnabled) ...[KycStep.training, KycStep.quiz]];
  KycStep? get nextStep => onboardingSteps.where((s) => steps[s] != KycState.done).firstOrNull;
  int get stepsDone => onboardingSteps.where((s) => steps[s] == KycState.done).length;
  int get kycStageCount => 3+(trainingEnabled?1:0)+(captainAreaEnabled?1:0);

  /// Count only visible KYC stages; hidden training is never marked complete.
  int get kycStagesDone =>
      [steps[KycStep.aadhaar], steps[KycStep.photo], steps[KycStep.bank]].where((s) => s == KycState.done).length +
      (captainAreaEnabled&&hasServiceArea?1:0)+
      (trainingEnabled && steps[KycStep.training] == KycState.done && steps[KycStep.quiz] == KycState.done ? 1 : 0);
  /// 8 Dec 2026 (Aman): the language picked on the first screen (or in Me) is kept on this
  /// phone, so the app opens in Telugu, Hindi or English every time after that.
  void rememberLang() {
    LocalFlags.set('lang_hi', lang == Lang.hi);
    LocalFlags.set('lang_te', lang == Lang.te);
  }
  Future<void> restoreLang() async {
    final hi = await LocalFlags.get('lang_hi'), te = await LocalFlags.get('lang_te');
    if (_disposed) return;
    final saved = te ? Lang.te : hi ? Lang.hi : null;
    if (saved != null && saved != lang) set(() => lang = saved);
  }
  String get langName => switch (lang) { Lang.hi => 'हिन्दी', Lang.te => 'తెలుగు', Lang.en => 'English' };

  /// Inline translation: English, Hindi, Telugu.
  String t(String en, String hi, String te) => switch (lang) { Lang.hi => hi, Lang.te => te, Lang.en => en };

  /// Light sign-up finished (name + number + code).
  void finishRegistration() {
    registered = true;
    exploring = true;
    if (notifications.isEmpty && !isLive) seedNotifications();
    if (onlineAfterSignUp && !isLive) online = true;
    onlineAfterSignUp = false;
    toast = t('Welcome, $firstName!', 'स्वागत है, $firstName!', 'స్వాగతం, $firstName!');
    notifyListeners();
  }

  /// KYC approved: jobs can be accepted now.
  // MARK: Review after "I agree" (27 Oct: the W13 review-call screen was removed)
  // After the first-time work profile the captain lands on Home. Approved: online straight away.
  // Not yet: the "Your profile is under review" pop-up; its call option shows after 30 minutes.

  /// Automatic review is expected within this time; then the captain may call the team.
  static const reviewWait = Duration(minutes: 30);
  DateTime? _reviewStartedLocal;

  /// Set when the captain agrees to the rules; going online happens once approval arrives.
  bool awaitingApproval = false;

  /// Home shows the under-review pop-up once when this is set.
  bool reviewNoticePending = false;

  /// 3 Dec (Aman): the application was just sent; the pop-up says "Documents submitted"
  /// and fades by itself.
  bool justSubmitted = false;

  /// 3 Dec (Aman): bumped when a Captain under review taps Go online, so Home's
  /// "waiting for approval" card lights up again for a few seconds.
  int reviewHighlight = 0;
  void highlightReview() => set(() => reviewHighlight++);

  /// 3 Dec (Aman): sign-up started from Go online continues into onboarding on its own
  /// once the Captain profile has loaded, instead of stopping on Home.
  bool resumeOnboarding = false;

  /// First-time work profile closing into Home's "Jobs from" chip (animation running).
  bool workSetupLanding = false;

  /// The "Jobs from" chip glows right after the work profile lands in it.
  bool chipGlow = false;

  DateTime? get reviewStartedAt => (isLive ? _date(liveCaptain['submittedAt']) : null) ?? _reviewStartedLocal;

  /// Application sent (or agreed to, when testing) and not yet approved.
  bool get underReview => registered && !signedUp && (isLive ? kycStatus == 'underReview' : reviewStartedAt != null);

  /// Time left before the call option shows (zero once 30 minutes have passed).
  Duration get callUnlocksIn {
    final start = reviewStartedAt;
    if (start == null) return Duration.zero;
    final left = start.add(reviewWait).difference(DateTime.now());
    return left.isNegative ? Duration.zero : left;
  }

  void startReview() => set(() {
        _reviewStartedLocal ??= DateTime.now();
        awaitingApproval = true;
      });

  /// Approved: go online without the captain having to tap anything.
  /// 14 Nov (Aman): "Your account is approved" shows on Home the first time the app is
  /// opened after approval (once per account on this phone).
  bool approvalNoticePending = false;
  String? _approvalChecked;
  String get _approvalKey => 'approvalSeen_$liveUid';
  void _checkApprovalSeen() {
    final account = liveUid;
    if (account.isEmpty || _approvalChecked == account) return;
    _approvalChecked = account;
    LocalFlags.get(_approvalKey).then((seen) {
      if (!seen && liveUid == account && signedUp) { approvalNoticePending = true; changed(); }
    });
  }
  void markApprovalSeen() {
    approvalNoticePending = false;
    if (liveUid.isNotEmpty) LocalFlags.set(_approvalKey, true);
  }

  void goOnlineAfterApproval() {
    if (isLive && liveCaptain['approved'] != true) return;
    awaitingApproval = false;
    if (online) return;
    set(() => online = true);
    if (isLive) liveSetOnline(true).catchError((Object _) => set(() => online = false));
  }

  void testSkipReview() {
    if (isLive) return;
    finishKyc();
    goOnlineAfterApproval();
  }

  void finishKyc() => set(() {
        signedUp = true;
        registered = true;
        exploring = true;
        kycFromJob = false;
        levelDay = 1;
        jobsToday = 0;
        jobLimit = 2;
        earnedToday = 0;
        approvedToday = 0;
        waitingToday = 0;
      });

  /// 13 Nov (Aman): goes offline and signs out on the server first, then clears the screen
  /// once (no flicker from a late Firebase sign-out).
  Future<void> logOut() async {
    if (isLive) {
      try {
        await liveSignOut();
      } catch (_) {
        // Signing out on this phone still completes below.
      }
    }
    _logOut();
  }

  void _logOut() => set(() {
        _reviewStartedLocal = null;
        workSetupLanding = false;
        awaitingApproval = false;
        reviewNoticePending = false;
        testSkipped.clear();
        signedUp = false;
        registered = false;
        exploring = false;
        online = false;
        notifications = [];
      });

  /// Fits the captain's area and, unless the job is flexible, their working hours.
  bool wantsJob(Job j) => _wantsArea(j) && (j.flexible || workSlots.isEmpty || _fitsTime(j));

  bool _fitsTime(Job j) => (j.windows.isEmpty ? [j.window] : j.windows).any((w) {
        final (a, b) = windowHours(w);
        return workSlots.any((t) => a * 60 < t.$2 && b * 60 > t.$1);
      });

  /// Jobs for today's plan (later days wait in the Jobs tab).
  List<Job> get todayJobs => queue.where((j) => j.day == 0).toList();
  List<Job> get laterJobs => queue.where((j) => j.day > 0).toList();

  /// "Any time" job: pick the window next to the captain's other jobs in the same building
  /// (least walking), else the first free window still ahead today.
  String fitFlexible(Job j) {
    final now = planNow.hour;
    final ahead = planWindows.where((w) => windowHours(w).$2 > now + 1).toList();
    final taken = {for (final q in todayJobs) if (!q.cancelled && q.status != JobStatus.done) q.window};
    final free = ahead.where((w) => !taken.contains(w)).toList();
    final pool = free.isEmpty ? ahead : free;
    if (pool.isEmpty) return planWindows.last;
    final mates = todayJobs.where((q) => q.society == j.society && !q.cancelled && q.status != JobStatus.done).map((q) => windowHours(q.window).$1).toList();
    if (mates.isEmpty) return pool.first;
    int gap(String w) => mates.map((m) => (windowHours(w).$1 - m).abs()).reduce((a, b) => a < b ? a : b);
    return (pool..sort((a, b) => gap(a).compareTo(gap(b)))).first;
  }

  /// The owner cancelled. If the captain had set off, they get the trip fee.
  /// BACKEND: comes from the server with the cancellation.
  void ownerCancels(String id, {required bool trip}) {
    final j = queue.where((x) => x.id == id).firstOrNull;
    if (j == null || j.cancelled) return;
    final wasNow = j.status == JobStatus.now;
    j.cancelled = true;
    j.tripPaid = trip;
    if (wasNow) {
      j.status = JobStatus.next;
      ownerNoteHeard = false;
      queue.where((x) => x.status == JobStatus.next && !x.cancelled && x.day == 0).firstOrNull?.status = JobStatus.now;
    }
    notify(trip ? WNotifKind.ownerCancelled : WNotifKind.ownerCancelledEarly, job: j);
    notifyListeners();
  }

  bool _wantsArea(Job j) => switch (workMode) {
        WorkMode.all => true,
        WorkMode.radius => j.km <= radiusKm,
        WorkMode.societies => chosenSocieties.isEmpty || chosenSocieties.contains(j.society),
        WorkMode.place => j.area == workPlace,
      };

  String get workSummary {
    if(captainAreaEnabled){final a=liveCaptain['serviceArea'];return a is Map?'${a['label']} · ${a['radiusKm']} km':'Set serving area';}
    switch (workMode) {
      case WorkMode.all:
        return t('All jobs', 'सभी काम', 'అన్ని పనులు');
      case WorkMode.radius:
        return t('Within $radiusKm km', '$radiusKm km के अंदर', '$radiusKm కి.మీ లోపు');
      case WorkMode.societies:
        final list = societyChoices.map((s) => s.name).where(chosenSocieties.contains).toList();
        if (list.isEmpty) return t('All jobs', 'सभी काम', 'అన్ని పనులు');
        return list.length > 1 ? '${list.first} +${list.length - 1}' : list.first;
      case WorkMode.place:
        return workPlace;
    }
  }

  /// Accept a job from the alert stack: it joins today's jobs (now if nothing is in progress,
  /// otherwise next in line) and shows on Home.
  void acceptOffer(Job j) {
    if (queue.any((x) => x.id == j.id)) return;
    if (j.flexible) {
      // Any time: the app picks the window that fits the plan best.
      final w = fitFlexible(j);
      j = j.copyWith(window: w, time: '${windowHours(w).$1}:00');
    }
    final later = j.day > 0;
    final nj = j.copyWith(status: later || queue.any((x) => x.status == JobStatus.now && x.day == 0) ? JobStatus.next : JobStatus.now);
    final at = queue.lastIndexWhere((x) => x.status != JobStatus.done) + 1;
    queue.insert(at, nj);
    acceptedToday += 1;
    notifyListeners();
  }

  void complete(KycStep s) => set(() => steps[s] = KycState.done);

  /// Sample-app shortcuts cannot complete steps in a Firebase session.
  final Set<KycStep> testSkipped = {};
  void testSkipStep(KycStep s) {
    if (isLive) return;
    set(() {
        testSkipped.add(s);
        steps[s] = KycState.done;
        if (s == KycStep.training && videosWatched < 3) videosWatched = 3;
    });
  }

  void resetJob() {
    beforeDone = {};
    afterDone = {};
    notifyListeners();
  }

  /// Keep every entry point on the last confirmed phase of this assigned job.
  N? workDestination(String id)=>switch(captainJobPhase(liveOrders[id],lenient:lenientSteps)){
    CaptainJobPhase.arrival=>N.goToVehicle,
    CaptainJobPhase.ownerNote=>N.ownerNote,
    CaptainJobPhase.identity=>N.faceCheck,
    CaptainJobPhase.beforePhotos=>N.beforePhotos,
    CaptainJobPhase.washing=>N.washing,
    CaptainJobPhase.afterPhotos=>N.afterPhotos,
    CaptainJobPhase.submitted=>N.jobDone,
    CaptainJobPhase.cancelled=>liveOrders[id]?['cancellationReason']=='slotExpired'?N.noShowCancelled:N.ownerCancelled,
    null=>null,
  };
  String? get resumableWorkId {
    final jobs=liveOrders.values.where((o)=>['onTheWay','washing','photosReady'].contains(o['status'])&&(_opened(o)||!(_date(o['slotStart'])?.isAfter(DateTime.now())??true))).toList();
    jobs.sort((a,b){
      int priority(Map<String,dynamic> o)=>o['status']=='washing'?0:o['status']=='onTheWay'?1:2;
      final stage=priority(a).compareTo(priority(b));
      return stage!=0?stage:(_date(b['slotStart'])??DateTime(2000)).compareTo(_date(a['slotStart'])??DateTime(2000));
    });
    return jobs.firstOrNull?['id'] as String?;
  }
  bool resumeWork(WRouterC router,{String? orderId}){
    if(!isLive){router.go(N.goToVehicle);return true;}
    final id=orderId??resumableWorkId;
    if(id==null)return false;
    final destination=workDestination(id);
    if(destination==null)return false;
    startJob(id);
    router.replace([R(destination)]);
    return true;
  }
  Future<void> refreshJob(String id) async {
    await _call(()async{
      final account=liveUid,order=await live!.readAssignedOrder(id);
      if(_disposed||liveUid!=account||order==null||order['captainId']!=account)return;
      liveOrders[id]=_withLocal({...order,'id':id});_rebuildQueue();changed();
    });
  }
  void startJob(String id) {
    if (isLive) {
      final j=queue.where((j)=>j.id==id&&!j.cancelled).firstOrNull;
      if(j==null) return;
      _workflowOrderId=id;
      _rebuildQueue(); changed(); return;
    }
    final j = queue.where((x) => x.id == id).firstOrNull;
    if (j == null || j.status != JobStatus.next) return;
    queue.where((x) => x.status == JobStatus.now).firstOrNull?.status = JobStatus.next;
    j.status = JobStatus.now;
    notifyListeners();
  }

  void finishJob() {
    if (isLive) { _workflowOrderId=null; shots.clear(); ownerNoteHeard=false; _rebuildQueue(); changed(); return; }
    ownerNoteHeard = false;
    final j = queue.where((x) => x.status == JobStatus.now).firstOrNull;
    if (j != null) {
      j.status = JobStatus.done;
      jobsToday += 1;
      earnedToday += j.pay;
      waitingToday += j.pay;
      queue.where((x) => x.status == JobStatus.next).firstOrNull?.status = JobStatus.now;
    }
    resetJob();
  }

  /// BACKEND: send a code to the new number / verify it.
  Future<void> requestPhoneChange(String p) async {
    if (isLive) { await _call(()=>live!.requestPhoneChange(p)); pendingPhone=p; return; }
    await sleepMs(700);
    pendingPhone = p;
  }

  Future<bool> confirmPhoneChange(String code) async {
    if(isLive){try{await _call(()=>live!.confirmPhoneChange(code));pendingPhone='';return true;}catch(_){return false;}}
    await sleepMs(600);
    if (code != '123456') return false;
    phone = pendingPhone;
    notify(WNotifKind.phoneChanged, deliver: false);
    return true;
  }

  /// BACKEND: payout UPI changes need a code to the registered phone first.
  Future<void> requestUPIChange(String u) async {
    if(isLive){await _call(()=>live!.requestAccountVerification());pendingUPI=u.trim();return;}
    await sleepMs(700);
    pendingUPI = u.toLowerCase();
  }

  Future<bool> confirmUPIChange(String code) async {
    if(isLive){try{await _call(()=>live!.confirmAccountVerification(code));await liveSavePayout(upi:pendingUPI);return true;}catch(_){return false;}}
    await sleepMs(600);
    if (code != '123456') return false;
    upi = pendingUPI;
    notify(WNotifKind.upiChanged, deliver: false);
    return true;
  }

  void resetDemo() {
    captainArrived();
    extraOffers = 2;
    acceptedToday = 0;
    workMode = WorkMode.all;
    chosenSocieties = {};
    workSlots = [];
    workDays = {};
    kycFromJob = false;
    onlineAfterSignUp = false;
    noShowCancelled = false;
    noShowDemo = false;
    notificationsOn = true;
    liveBanner = null;
    toast = null;
    lowSignal = false;
    batchedAlert = false;
    lateWash = false;
    darkPhoto = false;
    aiFlag = true;
    queue = sampleQueue();
    beforeDone = {};
    afterDone = {};
    online = false;
    jobsToday = 6;
    jobLimit = 8;
    earnedToday = 1040;
    waitingToday = 220;
    levelDay = 2;
    notifyListeners();
  }

  // MARK: Notification copy (English · Hindi · Telugu)

  String _planChangeBody(WNotif n) {
    final today = DateTime.now().toIso8601String().substring(0, 10);
    final when = n.day == null || n.day == today ? t('today', 'आज', 'ఈరోజు') : t('tomorrow', 'कल', 'రేపు');
    final m = n.minute;
    final at = m == null ? '' : ' ${(m ~/ 60) % 12 == 0 ? 12 : (m ~/ 60) % 12}:${(m % 60).toString().padLeft(2, '0')} ${m < 720 ? 'AM' : 'PM'}';
    return switch (n.change) {
      'added' => '${n.plate} · $when$at',
      'removed' => t('${n.plate} · $when$at is no longer yours', '${n.plate} · $when$at अब आपका नहीं है', '${n.plate} · $when$at ఇక మీది కాదు'),
      _ => t('${n.plate} is now $when$at', '${n.plate} अब $when$at', '${n.plate} ఇప్పుడు $when$at'),
    };
  }

  String title(WNotif n) {
    if(n.kind==WNotifKind.applicationReview&&n.reviewTitle!=null)return n.reviewTitle!;
    final rs = Fmt.rupees(n.amount);
    return switch (n.kind) {
      WNotifKind.applicationReview => 'Your Captain application has an update',
      WNotifKind.planChanged => switch (n.change) {
        'added' => t('New job added to your plan', 'आपके प्लान में नया काम', 'మీ ప్లాన్‌లో కొత్త పని'),
        'removed' => t('Job removed from your plan', 'आपके प्लान से काम हटाया गया', 'మీ ప్లాన్ నుండి పని తీసేశాం'),
        _ => t('Job time changed', 'काम का समय बदला', 'పని సమయం మారింది'),
      },
      WNotifKind.newJob => t('New job: $rs', 'नया काम: $rs', 'కొత్త పని: $rs'),
      WNotifKind.jobTaken => t('Job went to someone else', 'काम किसी और को मिल गया', 'పని వేరొకరికి వెళ్ళింది'),
      WNotifKind.ownerCancelled || WNotifKind.ownerCancelledEarly => t('Owner cancelled ${n.plate}', 'मालिक ने ${n.plate} रद्द किया', 'యజమాని ${n.plate} రద్దు చేశారు'),
      WNotifKind.gatePassReady => t('Gate pass is ready', 'गेट पास तैयार है', 'గేట్ పాస్ సిద్ధం'),
      WNotifKind.vehicleHelpAnswered => 'Your owner replied',
      WNotifKind.runningLate => t('You’re late for ${n.plate}', 'आप ${n.plate} के लिए लेट हैं', '${n.plate} కి మీరు ఆలస్యం'),
      WNotifKind.windowOpen => t('Time to start: ${n.plate}', 'शुरू करने का समय: ${n.plate}', 'మొదలుపెట్టే సమయం: ${n.plate}'),
      WNotifKind.finishSoon => t('25 min left for ${n.plate}', '${n.plate} के लिए 25 मिनट बचे', '${n.plate} కి 25 నిమిషాలే ఉన్నాయి'),
      WNotifKind.slotEnded => t('Slot is over. Update the job', 'समय खत्म। काम अपडेट करें', 'సమయం ముగిసింది. పని అప్‌డేట్ చేయండి'),
      WNotifKind.noShowPenalty => t('Job cancelled: penalty applied', 'काम रद्द: जुर्माना लगा', 'పని రద్దు: జరిమానా విధించబడింది'),
      WNotifKind.washApproved => t('Owner approved your wash', 'मालिक ने धुलाई मंज़ूर की', 'యజమాని మీ వాష్ ఆమోదించారు'),
      WNotifKind.problemReported => t('Money on hold: $rs', 'पैसे रोके गए: $rs', 'డబ్బు నిలిపివేయబడింది: $rs'),
      WNotifKind.payoutSent => t('$rs sent to your UPI', '$rs आपके UPI पर भेजे गए', '$rs మీ UPI కి పంపబడింది'),
      WNotifKind.upiChanged => t('Payout UPI changed', 'पेमेंट UPI बदला गया', 'చెల్లింపు UPI మార్చబడింది'),
      WNotifKind.levelUp => t('Day 2 done. Now 4 jobs a day', 'दिन 2 पूरा। अब रोज़ 4 काम', 'రోజు 2 పూర్తి. ఇప్పుడు రోజుకు 4 పనులు'),
      WNotifKind.probation => t('1 more day at 4 jobs', '4 कामों पर 1 दिन और', '4 పనులతో ఇంకో రోజు'),
      WNotifKind.blocked => t('You can’t take jobs now', 'आप अभी काम नहीं ले सकते', 'మీరు ఇప్పుడు పనులు తీసుకోలేరు'),
      WNotifKind.phoneChanged => t('Your phone number was changed', 'आपका फ़ोन नंबर बदला गया', 'మీ ఫోన్ నంబర్ మార్చబడింది'),
    };
  }

  String body(WNotif n) {
    if(n.kind==WNotifKind.applicationReview&&n.reviewBody!=null)return n.reviewBody!;
    final rs = Fmt.rupees(n.amount);
    return switch (n.kind) {
      WNotifKind.applicationReview => 'Open your application for the latest review.',
      WNotifKind.planChanged => _planChangeBody(n),
      WNotifKind.newJob => '${n.plate} · ${t('Tap to see', 'देखने के लिए दबाएं', 'చూడటానికి నొక్కండి')}',
      WNotifKind.jobTaken => t('Keep the app open. Next job comes soon.', 'ऐप खुला रखें। अगला काम जल्दी आएगा।', 'యాప్ తెరిచి ఉంచండి. తదుపరి పని త్వరలో వస్తుంది.'),
      WNotifKind.ownerCancelled => t('You get ₹[CANCELLATION FEE] for the trip.', 'सफ़र के ₹[CANCELLATION FEE] मिलेंगे।', 'ప్రయాణానికి ₹[CANCELLATION FEE] వస్తుంది.'),
      WNotifKind.ownerCancelledEarly => t('It’s off your plan. Nothing to do.', 'यह आपके प्लान से हट गया। कुछ नहीं करना है।', 'ఇది మీ ప్లాన్ నుండి తీసేశాం. ఏమీ చేయనక్కర్లేదు.'),
      WNotifKind.gatePassReady => t('Show it at the gate for ${n.plate}.', '${n.plate} के लिए गेट पर दिखाएं।', '${n.plate} కోసం గేట్ వద్ద చూపించండి.'),
      WNotifKind.vehicleHelpAnswered => 'Open the job for the updated parking answer.',
      WNotifKind.runningLate => latePenalties ? t('Reach now. −₹1 for every late minute.', 'अभी पहुँचें। हर लेट मिनट पर −₹1।', 'ఇప్పుడే చేరుకోండి. ప్రతి ఆలస్య నిమిషానికి −₹1.') : t('Reach now and finish it today.', 'अभी पहुँचें और आज ही पूरा करें।', 'ఇప్పుడే చేరుకుని ఈరోజే పూర్తి చేయండి.'),
      WNotifKind.windowOpen => t('Its time window has started. The timer is on.', 'इसका समय शुरू हो गया है। टाइमर चालू है।', 'దీని సమయం మొదలైంది. టైమర్ ఆన్‌లో ఉంది.'),
      WNotifKind.finishSoon => t('You haven’t started yet. Go now to finish on time.', 'आपने अभी शुरू नहीं किया। समय पर पूरा करने के लिए अभी जाएं।', 'మీరు ఇంకా మొదలుపెట్టలేదు. సమయానికి పూర్తి చేయడానికి ఇప్పుడే వెళ్ళండి.'),
      WNotifKind.slotEnded => t('Tap I’m at the vehicle, or tell us in Help. Otherwise the job is cancelled.', '‘मैं गाड़ी के पास हूँ’ दबाएं या मदद में बताएं। नहीं तो काम रद्द होगा।',
          '‘నేను వాహనం దగ్గర ఉన్నాను’ నొక్కండి లేదా సహాయంలో చెప్పండి. లేదంటే పని రద్దవుతుంది.'),
      WNotifKind.noShowPenalty => t('You didn’t reach ${n.plate} in time. Owner got a full refund.', 'आप ${n.plate} तक समय पर नहीं पहुँचे। मालिक को पूरे पैसे वापस मिले।',
          'మీరు ${n.plate} కి సమయానికి చేరుకోలేదు. యజమానికి పూర్తి డబ్బు తిరిగి వచ్చింది.'),
      WNotifKind.washApproved => isLive?'$rs in approved earnings. Open Money for payout records.':t('$rs comes tonight before 12.', '$rs आज रात 12 से पहले आएंगे।', '$rs ఈ రాత్రి 12 లోపు వస్తుంది.'),
      WNotifKind.problemReported => t('Owner reported a problem. We decide in 24 hours.', 'मालिक ने समस्या बताई। 24 घंटे में फ़ैसला होगा।', 'యజమాని సమస్య చెప్పారు. 24 గంటల్లో నిర్ణయం.'),
      WNotifKind.payoutSent => isLive?'Open Money to view the recorded transfer and reference.':t('For 9 jobs on Fri, 9 Oct.', 'शुक्र, 9 अक्टू के 9 कामों के लिए।', 'శుక్ర, 9 అక్టో 9 పనులకు.'),
      WNotifKind.upiChanged => t('Money now goes to $upi.', 'अब पैसे $upi पर जाएंगे।', 'ఇకపై డబ్బు $upi కి వెళ్తుంది.'),
      WNotifKind.levelUp => t('Keep ratings at 4★ or more.', 'रेटिंग 4★ या ज़्यादा रखें।', 'రేటింగ్ 4★ లేదా ఎక్కువ ఉంచండి.'),
      WNotifKind.probation => t('An owner gave 3★. Watch the 30-sec tip.', 'एक मालिक ने 3★ दिए। 30 सेकंड की टिप देखें।', 'ఒక యజమాని 3★ ఇచ్చారు. 30 సెకన్ల టిప్ చూడండి.'),
      WNotifKind.blocked => t('Too many low ratings. You can ask us to check.', 'बहुत सी कम रेटिंग। हमसे जाँच करवा सकते हैं।', 'చాలా తక్కువ రేటింగ్‌లు. మమ్మల్ని తనిఖీ చేయమని అడగవచ్చు.'),
      WNotifKind.phoneChanged => t('If this wasn’t you, open Help now.', 'अगर यह आपने नहीं किया, तो अभी मदद खोलें।', 'ఇది మీరు కాకపోతే, ఇప్పుడే సహాయం తెరవండి.'),
    };
  }

  String categoryTitle(WNotifCategory c) => switch (c) {
        WNotifCategory.jobs => t('Jobs', 'काम', 'పనులు'),
        WNotifCategory.money => t('Money', 'पैसे', 'డబ్బు'),
        WNotifCategory.level => t('Level', 'लेवल', 'స్థాయి'),
        WNotifCategory.account => t('Account', 'अकाउंट', 'ఖాతా'),
      };

  String categoryDetail(WNotifCategory c) => switch (c) {
        WNotifCategory.jobs => t('New jobs, gate pass, cancellations', 'नए काम, गेट पास, रद्द काम', 'కొత్త పనులు, గేట్ పాస్, రద్దులు'),
        WNotifCategory.money => t('Approvals, payouts, money on hold', 'मंज़ूरी, पेमेंट, रोके गए पैसे', 'ఆమోదాలు, చెల్లింపులు, నిలిపివేసిన డబ్బు'),
        WNotifCategory.level => t('Your level and job limit', 'आपका लेवल और काम की सीमा', 'మీ స్థాయి మరియు పనుల పరిమితి'),
        WNotifCategory.account => t('Blocks and number changes. Always on.', 'ब्लॉक और नंबर बदलना। हमेशा चालू।', 'బ్లాక్ మరియు నంబర్ మార్పులు. ఎప్పుడూ ఆన్.'),
      };

  // MARK: Notification actions

  int get unreadCount => notifications.where((n) => !n.read).length;

  /// Records a notification and, if settings allow, alerts the captain.
  /// New-job alerts always ring while Online (going Offline is how to stop them).
  void notify(WNotifKind kind, {Job? job, int? amount, bool deliver = true}) {
    final jobId = job?.id;
    final last = notifications.where((n) => n.kind == kind && n.jobId == jobId).firstOrNull;
    if (last != null && DateTime.now().difference(last.date).inSeconds < 60) return;
    final n = WNotif(id: newId('w'), kind: kind, date: DateTime.now(), jobId: jobId, plate: job?.plate ?? '', amount: amount ?? job?.pay ?? 0);
    notifications = [n, ...notifications];
    notifyListeners();
    if (!deliver) return;
    _present(n);
  }
  void _present(WNotif n){
    final kind=n.kind;
    // 3 Dec: approval shows as the full congratulation pop-up instead of a banner.
    if (kind == WNotifKind.applicationReview && signedUp && Device.appIsActive) return;
    final ringsAnyway = (kind == WNotifKind.newJob && online) || kind == WNotifKind.planChanged;
    if (!notificationsOn) return;
    if (!ringsAnyway && kind.category != WNotifCategory.account && notifPrefs.off.contains(kind.category)) return;
    if (!ringsAnyway && notifPrefs.isMuted) return;
    final silent = !ringsAnyway && (!notifPrefs.soundOn || (notifPrefs.quietHours && WNotifPrefs.inQuietHours));
    if (Device.appIsActive) {
      liveBanner = n;
      if (kind == WNotifKind.planChanged) { Device.chime(); } else if (!silent) { Device.ding(); }
      Device.buzz(true);
      notifyListeners();
    } else if (systemPermission != Permission.denied) {
      Device.systemNotify(title(n), body(n), silent: silent);
    }
  }

  // Live inbox actions persist on the server; these sets are demo-only.
  final Set<String> _readNotifs = {}, _unreadNotifs = {};
  void markRead(String id) { if(isLive){_notificationAction([id],'read');return;} set(() { _readNotifs.add(id); _unreadNotifs.remove(id); notifications.where((n) => n.id == id).firstOrNull?.read = true; }); }
  void markUnread(String id) { if(isLive){_notificationAction([id],'unread');return;} set(() { _unreadNotifs.add(id); _readNotifs.remove(id); notifications.where((n) => n.id == id).firstOrNull?.read = false; }); }
  void markAllRead() { if(isLive){_notificationAction(notifications.where((n)=>!n.read).map((n)=>n.id).toList(),'read');return;} set(() {
        for (final n in notifications) {
          n.read = true;
          _readNotifs.add(n.id);
          _unreadNotifs.remove(n.id);
        }
      }); }
  void deleteNotification(String id) { if(isLive){_notificationAction([id],'delete');return;} set(() { _deletedNotifs.add(id); notifications.removeWhere((n) => n.id == id); }); }
  void clearNotifications() { if(isLive){_notificationAction(notifications.map((n)=>n.id).toList(),'delete');return;} set(() { _deletedNotifs.addAll(notifications.map((n) => n.id)); notifications = []; }); }

  // MARK: v2 SH-NOTIFY — ask once after install
  bool notifyAsked = false;
  bool? _savedPushPreference;
  Future<void>? _pendingAlertSync;
  bool get alertsProfileReady => liveUid.isEmpty || _accountActive;
  Future<Permission> pushStatus() async => isLive && live!.supportsPush ? await live!.pushPermission() : Device.notificationPermission;
  Future<bool> shouldAskNotificationsFirst() async {
    notifyAsked = await LocalFlags.get('notifyAsked');
    if (isLive && live!.supportsPush) {
      if (_savedPushPreference == false || await LocalFlags.get('captainAlertChoice')) return false;
      if (_savedPushPreference == true) return !notifyAsked && await pushStatus() != Permission.allowed;
      // Older installs could grant iOS permission before registration without
      // saving a role preference. Offer the existing opt-in once on that account.
      return !notifyAsked || (_accountActive && await pushStatus() == Permission.allowed);
    }
    if (notifyAsked) return false;
    if (await pushStatus() == Permission.allowed) {
      notifyAsked = true;
      await LocalFlags.set('notifyAsked', true);
      return false;
    }
    return true;
  }

  Future<void> answerNotificationsFirst({required bool yes, bool denied = false}) async {
    notifyAsked = true;
    await LocalFlags.set('notifyAsked', true);
    if (isLive && live!.supportsPush) {
      final account = live!.uid;
      final key = 'captainAlertsPending/${account ?? "guest"}';
      await LocalFlags.set('captainAlertChoice', true);
      await LocalFlags.set(key, yes);
      if (!yes) return;
      if (denied) {
        await Device.openSettings();
        return;
      }
      try {
        final permission = await live!.requestPushPermission();
        if (permission != Permission.allowed) await LocalFlags.set(key, false);
        if (_disposed || (account != null && account != live!.uid)) return;
        set(() => systemPermission = permission);
        await syncCaptainAlerts();
      } catch (e) {
        if (!_disposed) set(() => toast = backendError(e));
      }
      return;
    }
    if (!yes) return;
    if (denied) {
      await Device.openSettings();
      return;
    }
    setNotifications(true);
  }

  Future<void> syncCaptainAlerts() {
    final pending = _pendingAlertSync;
    if (pending != null) return pending;
    late final Future<void> task;
    task = _syncCaptainAlerts().whenComplete(() {
      if (identical(_pendingAlertSync, task)) _pendingAlertSync = null;
    });
    return _pendingAlertSync = task;
  }

  Future<void> _syncCaptainAlerts() async {
    final backend = live, account = liveUid, generation = _accountGeneration;
    bool current() => !_disposed && _accountActive && _accountGeneration == generation && backend?.uid == account;
    if (backend == null || !backend.supportsPush || account.isEmpty || !current()) return;
    final key = 'captainAlertsPending/$account';
    if (await LocalFlags.get('captainAlertsPending/guest') && current()) {
      await LocalFlags.set(key, true);
      await LocalFlags.set('captainAlertsPending/guest', false);
    }
    if (await LocalFlags.get(key) && current()) {
      if (_savedPushPreference == null) {
        if (await backend.pushPermission() != Permission.allowed || !current()) return;
        await backend.call('setPushPreference', {'role': 'captain', 'enabled': true});
      }
      if (!current()) return;
      await LocalFlags.set(key, false);
    }
    if (current()) await backend.registerPush('captain');
  }

  void setNotifications(bool on) {
    set(() => notificationsOn = on);
    if(isLive) {
      if(on && live!.supportsPush) {
        live!.enablePush('captain').catchError((Object e)=>set(()=>toast=backendError(e)));
      } else if(!on) {live!.call('setPushPreference',{'role':'captain','enabled':false}).catchError((Object e){set(()=>toast=backendError(e));return <String,dynamic>{};});}
      else if(on){Device.requestNotifications().then((p)=>set(()=>systemPermission=p));}
      return;
    }
    if (on) Device.requestNotifications().then((p) => set(() => systemPermission = p));
  }

  void refreshSystemPermission() {if(isLive&&live!.supportsPush){live!.pushPermission().then((p)=>set(()=>systemPermission=p)).catchError((Object _){});}else{set(() => systemPermission = Device.notificationPermission);}}
  void mute(int? seconds) => set(() => notifPrefs.mutedUntil = seconds == null ? null : DateTime.now().add(Duration(seconds: seconds)));
  void muteUntilMorning() => set(() => notifPrefs.mutedUntil = addDays(startOfDay(DateTime.now()), 1).add(const Duration(hours: 8)));

  void seedNotifications() {
    final now = DateTime.now();
    DateTime h(double x) => now.subtract(Duration(minutes: (x * 60).round()));
    final j = sampleQueue()[0];
    notifications = [
      WNotif(id: 'w_gate', kind: WNotifKind.gatePassReady, date: h(0.2), jobId: j.id, plate: j.plate),
      WNotif(id: 'w_approved', kind: WNotifKind.washApproved, date: h(1.5), jobId: 'j3', plate: 'TS 08 GK 2210', amount: 140),
      WNotif(id: 'w_held', kind: WNotifKind.problemReported, date: h(3), jobId: 'j_old', plate: 'TS 09 EA 4521', amount: 116),
      WNotif(id: 'w_oldjob', kind: WNotifKind.newJob, date: h(5), jobId: 'j_gone', plate: 'TS 07 CC 1188', amount: 116, read: true),
      WNotif(id: 'w_payout', kind: WNotifKind.payoutSent, date: h(17), amount: 1262),
      WNotif(id: 'w_level', kind: WNotifKind.levelUp, date: h(20), read: true),
      WNotif(id: 'w_phone', kind: WNotifKind.phoneChanged, date: h(60), read: true),
    ];
    notifyListeners();
  }

  // MARK: No-show (captain accepted but doesn't reach / update the job)

  /// Demo: late → slot over, update the job → job cancelled + penalty. Stops if the captain
  /// taps "I'm at the vehicle" in time.
  void startNoShowDemo(VoidCallback onCancelled) {
    if (_noShowJob != null || noShowCancelled) return;
    final j = current;
    _noShowJob = runTask((task) async {
      await sleepMs(5000);
      if (task.cancelled) return;
      jobLate = true;
      notify(WNotifKind.runningLate, job: j);
      await sleepMs(8000);
      if (task.cancelled) return;
      slotEnded = true;
      notify(WNotifKind.slotEnded, job: j);
      await sleepMs(9000);
      if (task.cancelled) return;
      noShowCancelled = true;
      noShowPlate = j.plate;
      queue.removeWhere((x) => x.id == j.id);
      queue.where((x) => x.status == JobStatus.next).firstOrNull?.status = JobStatus.now;
      notify(WNotifKind.noShowPenalty, job: j);
      _noShowJob = null;
      onCancelled();
    });
  }

  // MARK: Live data (Firebase)
  // The designed screens read the same fields as the sample app. With [live] set they are filled
  // from Firebase, and actions call the backend. Deferred integrations are listed
  // in docs/STATUS.md and show [notYet] instead of pretending.

  final LiveBackend? live;
  bool get isLive => live != null;
  String liveUid = '';
  bool liveLoaded = false;
  bool _accountActive = false;
  int _accountGeneration = 0;
  int accountResetRevision = 0;
  bool liveOrdersLoaded = false;
  Map<String, dynamic> liveCaptain = {}, liveConfig = {};
  final Map<String, Map<String, dynamic>> liveOrders = {};
  /// OP-PAYROLL: WhatsApp photo prompts the Captain already opened (features/payroll_mode.dart).
  final Set<String> whatsAppDismissed = {};
  /// 8 Dec 2026 (Aman): no selfie check and photos kept with tips. Turns on when the
  /// server sets config/operations.lenientCaptainSteps (after Ajay's backend is live),
  /// so this app keeps working with the backend that is live today.
  bool get lenientSteps => !isLive || liveConfig['lenientCaptainSteps'] == true;
  List<Job> liveOffers = [];
  final _offerFeed = CaptainOfferFeed();
  Timer? _nextOfferExpiry;
  bool _inboxLoaded=false;
  final Map<String, DateTime> offerExpiry = {};
  final Map<String, String> offerOutcomes = {};
  String lastOfferOutcome = 'expired';
  void Function()? onOffersChanged;
  List<Map<String, dynamic>> liveEarnings = [];
  String? selectedPayoutId,selectedHeldOrderId;
  List<Map<String,dynamic>> get payouts=>[for(final p in liveCaptain['payouts'] as List? ?? [])if(p['paymentMode']==(liveCaptain['paymentMode']??'test'))Map<String,dynamic>.from(p)];
  Map<String,dynamic>? get selectedPayout=>payouts.where((p)=>p['id']==selectedPayoutId).firstOrNull??payouts.firstOrNull;
  Map<String,dynamic>? get selectedHeldOrder=>liveOrders[selectedHeldOrderId??heldEarnings.firstOrNull?['orderId']];
  Future<void> explainHeld(BuildContext context)async{
    if(!isLive)return;
    final order=selectedHeldOrder;
    if(order==null)return;
    try{final clip=await captureVoice(context);if(clip==null)return;await live!.uploadDisputeResponse(order['id'],clip.bytes,clip.seconds);set(()=>toast=t('Response sent','जवाब भेज दिया','సమాధానం పంపబడింది'));}catch(e){set(()=>toast=e is MediaAccessException?e.message:backendError(e));}
  }
  void Function(String orderId,String reason)? onJobCancelled;
  Set<String> kycUploaded = {};
  String kycStatus = 'notSubmitted';
  final List<StreamSubscription<dynamic>> _liveSubs = [], _accountSubs = [];
  Timer? _heartbeat;
  Timer? _locationTimer;
  bool _sharingLocation=false,_locationBusy=false,_foreground=true;
  late final _presence=CaptainPresence((uid) async {
    if(isLive&&!_disposed&&liveUid==uid)await live!.call('setCaptainOnline',{'online':true});
  });
  void foreground(bool value){
    _foreground=value;
    if(isLive){_presence.foreground(value);if(value)_applyLiveOffers();}
  }
  Future<void> openDirections()async{
    final job=current;
    if(!isLive){await Device.openMapsSearch(job.fullAddress);return;}
    if(job.id.isEmpty||job.cancelled)return;
    try{
      final p=await live!.currentPosition();
      await live!.call('setCaptainPosition',{'latitude':p.latitude,'longitude':p.longitude});
      _sharingLocation=true;
      await _shareCurrentLocation();
      _locationTimer??=Timer.periodic(const Duration(seconds:15),(_)=>_shareCurrentLocation());
    }catch(e){set(()=>toast=backendError(e));}
    final pin=liveOrder(job.id)?['vehiclePosition'];
    final destination=pin is Map&&pin['latitude'] is num&&pin['longitude'] is num?'${pin['latitude']},${pin['longitude']}':job.fullAddress;
    await Device.openMapsSearch(destination);
  }
  Future<void> _shareCurrentLocation()async{
    if(!_sharingLocation||!_foreground||_locationBusy||liveUid.isEmpty||!['onTheWay','washing'].contains(liveOrder(current.id)?['status']))return;
    _locationBusy=true;try{await live!.shareLocation(current.id);}catch(_){/* Existing samples expire; never invent a new position. */}finally{_locationBusy=false;}
  }
  Timer? _preferenceSave;
  bool _disposed=false;
  Future<void> _preferenceQueue = Future.value();
  String? _profilePhotoPath, _workflowOrderId, _shotJobId;
  final Map<String,String> _evidenceVersions = {};

  Map<String,dynamic> _preferences()=>{'role':'captain','enabled':notificationsOn,'soundOn':notifPrefs.soundOn,'quietHours':notifPrefs.quietHours,'mutedUntil':notifPrefs.mutedUntil?.millisecondsSinceEpoch,'offCategories':[for(final c in notifPrefs.off) if(c!=WNotifCategory.account)c.name],'jobAlertSound':notifPrefs.jobAlertSound};
  void _savePreferences(){
    if(!isLive||liveUid.isEmpty)return;
    final account=liveUid,generation=_accountGeneration,value=_preferences();
    _preferenceSave?.cancel();
    _preferenceSave=Timer(const Duration(milliseconds:300),(){_preferenceQueue=_preferenceQueue.then((_)async{if(_accountActive&&generation==_accountGeneration&&liveUid==account)await live!.call('saveNotificationPreferences',value);}).catchError((Object e){if(_accountActive&&generation==_accountGeneration&&liveUid==account){toast=backendError(e);changed();}});});
  }
  Future<void> setProfilePhoto(Uint8List? bytes) async {
    if(!isLive){set(()=>profilePhoto=bytes);return;}
    // Speed (30 Oct): show it at once; the upload follows, and a failure puts the old one back.
    final before=profilePhoto;
    set(()=>profilePhoto=bytes);
    try{await live!.saveProfilePhoto('captain',bytes);}catch(e){set((){profilePhoto=before;toast=backendError(e);});}
  }
  Future<void> _notificationAction(List<String> ids,String action)async{try{await live!.notificationAction(ids,action);}catch(e){set(()=>toast=backendError(e));}}

  static const notYet = 'This isn’t available yet. Call us and we’ll do it for you.';
  bool blockLive([String? message]) {
    if (!isLive) return false;
    set(() => toast = message ?? t(notYet, 'यह अभी उपलब्ध नहीं है। हमें कॉल करें, हम कर देंगे।', 'ఇది ఇంకా అందుబాటులో లేదు. మాకు కాల్ చేయండి, మేము చేస్తాము.'));
    return true;
  }

  /// Profile → Delete account. Returns an error for the dialog, or null when the account is gone.
  Future<String?> deleteAccount() async {
    if (isLive) {
      try {
        await live!.deleteAppAccount('captain');
        resetDeletedAccountData();return null;
      } catch(e) { return backendError(e); }
    }
    await Future<void>.delayed(const Duration(milliseconds: 600));
    _logOut();
    return null;
  }

  void _startLive() {
    queue = [];
    notifications = [];
    online = false;
    jobsToday = 0;
    earnedToday = 0;
    approvedToday = 0;
    waitingToday = 0;
    levelDay = 1;
    jobLimit = 0;
    rating = 0;
    name = '';
    phone = '';
    upi = '';
    _liveSubs.add(live!.catalog.listen((s) => set(() {liveConfig = s.data() ?? {};Support.configure(liveConfig);_applySteps();}), onError: (Object e) => set(() => toast = backendError(e))));
    // Never hold the start screen longer than 8 s (offline): the app then opens as usual.
    Timer(const Duration(seconds: 8), () { _launchWaitOver = true; changed(); });
    _liveSubs.add(live!.sessions.listen((user) {
      final uid = user?.phoneNumber != null ? user!.uid : '';
      if (!sessionKnown) { sessionKnown = true; changed(); }
      if (uid != liveUid) _bindLive(uid);
    }));
    _heartbeat = Timer.periodic(const Duration(seconds: 60), (_) {
      if(liveUid.isNotEmpty) { _rebuildQueue(); _applyEarnings(); changed(); }
      if (isLive && online && liveUid.isNotEmpty) unawaited(_presence.refresh());
    });
  }

  void _clearPrivateAccountData() {
    _savedPushPreference = null;
    _pendingAlertSync = null;
    _nextOfferExpiry?.cancel();
    name='';phone='';upi='';pendingPhone='';pendingUPI='';rating=0;
    registered=false;signedUp=false;exploring=false;online=false;onlineAfterSignUp=false;
    profilePhoto=null;_profilePhotoPath=null;liveCaptain={};kycUploaded={};kycStatus='notSubmitted';
    steps={};testSkipped.clear();videosWatched=0;notifications=[];liveBanner=null;notifPrefs=WNotifPrefs();notificationsOn=false;
    _readNotifs.clear();_unreadNotifs.clear();_deletedNotifs.clear();_inboxLoaded=false;
    liveOrders.clear();liveOffers=[];liveEarnings=[];queue=[];_offerFeed.clear();offerOutcomes.clear();offerExpiry.clear();
    shots.clear();_evidenceVersions.clear();_evidenceUploads.clear();stepQueue.steps.clear();_offlineRestoredFor=null;_disk=null;stepQueue.disk=null;beforeDone={};afterDone={};
    _workflowOrderId=null;_shotJobId=null;ownerNoteHeard=false;kycFromJob=false;
    workMode=WorkMode.all;radiusKm=3;chosenSocieties={};workPlace='';workSlots=[];workDays={};
    _reviewStartedLocal=null;awaitingApproval=false;reviewNoticePending=false;justSubmitted=false;resumeOnboarding=false;workSetupLanding=false;chipGlow=false;
    levelDay=1;jobLimit=0;jobsToday=0;earnedToday=0;approvedToday=0;waitingToday=0;
    _preferenceSave?.cancel();_locationTimer?.cancel();_locationTimer=null;_sharingLocation=false;_presence.clear();
    noShowPlate='';noShowCancelled=false;noShowDemo=false;jobLate=false;slotEnded=false;
  }

  void resetDeletedAccountData() {
    _accountActive=false;_clearPrivateAccountData();accountResetRevision++;changed();
  }

  void _bindLive(String uid) {
    final old=liveUid;
    _accountGeneration++;
    _accountActive=false;
    final generation=_accountGeneration;
    _clearPrivateAccountData();
    if(uid.isEmpty && old.isNotEmpty)accountResetRevision++;
    for (final s in _accountSubs) {
      s.cancel();
    }
    _accountSubs.clear();
    _presence.clear();
    liveUid = uid;
    liveLoaded = uid.isEmpty;
    liveOrdersLoaded = uid.isEmpty;
    liveCaptain = {};
    _workflowOrderId=null; _shotJobId=null; _evidenceVersions.clear(); shots.clear();_evidenceUploads.clear();stepQueue.steps.clear();_offlineRestoredFor=null;_disk=null;stepQueue.disk=null;
    _sharingLocation=false;_locationTimer?.cancel();_locationTimer=null;
    profilePhoto=null;_profilePhotoPath=null;_preferenceSave?.cancel();
    _readNotifs.clear();_unreadNotifs.clear();_deletedNotifs.clear();
    liveOrders.clear();
    liveOffers = [];_offerFeed.clear();offerOutcomes.clear();offerExpiry.clear();_inboxLoaded=false;
    liveEarnings = [];
    kycUploaded = {};
    queue = [];
    notifications = [];
    registered = false;
    signedUp = false;
    online = false;
    if (uid.isEmpty) {
      changed();
      return;
    }
    _accountSubs.add(live!.profile(uid).listen((s){
      if(liveUid!=uid || generation!=_accountGeneration || s.metadata.isFromCache)return;
      final state=appAccountRoleState(s.data(),'captain');
      if(state!=AppAccountRoleState.active){
        final hadData=registered||name.isNotEmpty||liveCaptain.isNotEmpty;
        _accountActive=false;
        _clearPrivateAccountData();
        if(hadData)accountResetRevision++;
        if(state!=AppAccountRoleState.absent && !live!.registrationInProgress)live!.signOut().catchError((Object _){});
        changed();return;
      }
      final d=s.data()??{},p=d['notificationPreferences']?['captain'];
      _savedPushPreference = d['captainPushEnabled'] as bool?;
      if(!_accountActive){_accountActive=true;unawaited(syncCaptainAlerts().catchError((Object _) {}));_bindCaptainData(uid,generation);}
      notificationsOn=d['captainPushEnabled']==true;
      if(p is Map){notifPrefs.soundOn=p['soundOn']!=false;notifPrefs.jobAlertSound=['loud','normal','off'].contains(p['jobAlertSound'])?p['jobAlertSound'] as String:'loud';notifPrefs.quietHours=p['quietHours']==true;notifPrefs.mutedUntil=p['mutedUntil'] is num?DateTime.fromMillisecondsSinceEpoch((p['mutedUntil'] as num).toInt()):null;notifPrefs.off={for(final c in WNotifCategory.values)if(c!=WNotifCategory.account&&(p['offCategories'] as List? ?? []).contains(c.name))c};}
      final path=d['captainPhotoPath'] as String?;
      if(path!=_profilePhotoPath){_profilePhotoPath=path;if(path==null) {
        profilePhoto=null;
      } else {
        live!.photo(path).then((bytes){if(_accountActive&&generation==_accountGeneration&&liveUid==uid&&path==_profilePhotoPath){profilePhoto=bytes;changed();}}).catchError((Object e){if(liveUid==uid)set(()=>toast=backendError(e));});
      }}
      changed();
    },onError:(Object e)=>set(()=>toast=backendError(e))));

    changed();
  }

  void _bindCaptainData(String uid,int generation) {
    _accountSubs.add(live!.captain(uid).listen((s) {
      if (liveUid != uid || generation != _accountGeneration || !_accountActive || s.metadata.isFromCache) return;
      final d = s.data() ?? {};
      final status = d['kycStatus'] as String? ?? 'notSubmitted';
      if (status != kycStatus || liveCaptain.isEmpty) {
        live!.uploadedKyc().then((files) {
          if (liveUid != uid || generation != _accountGeneration || !_accountActive || s.metadata.isFromCache) return;
          kycUploaded = files;
          _applySteps();
          changed();
        }).catchError((Object _) {});
      }
      liveCaptain = d;
      videosWatched=(d['trainingVideos'] as List? ?? []).length;
      _applySteps();
      liveLoaded = true;
      kycStatus = status;
      if (d.isNotEmpty) {
        name = d['name'] as String? ?? name;
        phone = (d['phone'] as String? ?? '').replaceFirst('+91', '');
        upi = d['upi'] as String? ?? upi;
        rating = (d['ratingCount'] as num? ?? 0) > 0 ? (d['rating'] as num).toDouble() : 0;
        online = d['online'] == true;
        registered = true;
        exploring = true;
        final wasApproved = signedUp;
        signedUp = d['approved'] == true;
        if (signedUp) _checkApprovalSeen();
        // Approved while waiting after 'I agree': go online by itself.
        if (!wasApproved && signedUp && awaitingApproval) Future.microtask(goOnlineAfterApproval);
        levelDay = (d['levelDay'] as num? ?? levelDay).toInt();
        jobLimit = (d['jobLimit'] as num? ?? 0).toInt();
        // New preferences survive restarts at their exact half-hour boundaries.
        // Historical accounts retain the legacy whole-window interpretation.
        final windows = [for (final w in d['workingWindows'] as List? ?? []) ((w['startHour'] as num).toInt(), (w['endHour'] as num).toInt())]..sort((a, b) => a.$1.compareTo(b.$1));
        final mine = serverWindowsFor(workSlots);
        final same = windows.length == mine.length && [for (var i = 0; i < mine.length; i++) windows[i] == mine[i]].every((x) => x);
        workDays = {for (final x in d['workingDays'] as List? ?? []) if (x is num && x >= 1 && x <= 7) x.toInt()};
        if (d['workingSlots'] is List) {
          workSlots = mergeSlots([for (final s in d['workingSlots']) ((s['startMinute'] as num).toInt(), (s['endMinute'] as num).toInt())]);
        } else if (!same) {
          workSlots = windows.isEmpty || windows.length >= serverWorkWindows.length ? [] : mergeSlots([for (final w in windows) (w.$1 * 60, w.$2 * 60)]);
        }
        final societies = [for (final id in (d['societyIds'] as List? ?? d['requestedSocietyIds'] as List? ?? [])) _societyName(id)];
        if (societies.isNotEmpty) {
          workMode = WorkMode.societies;
          chosenSocieties = societies.toSet();
        }
        final pref=d['areaPreference'];
        if(pref is Map){workMode=WorkMode.values.where((w)=>w.name==pref['mode']).firstOrNull??WorkMode.all;radiusKm=(pref['radiusKm'] as num? ?? radiusKm).toInt();workPlace=pref['place'] as String? ?? workPlace;if(pref['societyIds'] is List)chosenSocieties={for(final id in pref['societyIds'])_societyName(id)};}
      }
      _applySteps();
      _applyEarnings();
      _offerFeed.mode=liveCaptain['paymentMode'] as String?;
      _applyLiveOffers();
      _presence.profile(uid,online:online);
      changed();
    }, onError: (Object e) => set(() => toast = backendError(e))));
    _accountSubs.add(live!.orders(uid, captain: true).listen((s) {
      if(liveUid!=uid || generation!=_accountGeneration || !_accountActive || s.metadata.isFromCache)return;
      receiveLiveOrders(uid,[for(final d in s.docs){...d.data(),'id':d.id}],fromCache:s.metadata.isFromCache);
    }, onError: (Object e) => set(() => toast = backendError(e))));
    _accountSubs.add(live!.offers(uid).listen((s) {
      if (liveUid != uid || generation != _accountGeneration || !_accountActive || s.metadata.isFromCache) return;
      _offerFeed.records=[for(final doc in s.docs)doc.data()];
      _applyLiveOffers();
    }, onError: (Object e) => set(() => toast = backendError(e))));
    _accountSubs.add(live!.earnings(uid).listen((s) {
      if (liveUid != uid || generation != _accountGeneration || !_accountActive || s.metadata.isFromCache) return;
      liveEarnings = [for (final d in s.docs) {...d.data(), 'id': d.id}];
      _applyEarnings();
      changed();
    }, onError: (Object e) => set(() => toast = backendError(e))));
    _accountSubs.add(live!.inbox(uid).listen((s) {
      if (liveUid != uid || generation != _accountGeneration || !_accountActive || s.metadata.isFromCache) return;
      final previous=notifications.map((n)=>n.id).toSet();
      notifications = [
        for (final d in s.docs)
          if (d.data()['role'] == 'captain' && d.data()['deletedAt']==null) _liveNotif(d.id, d.data()),
      ];
      if(_inboxLoaded){for(final n in notifications.where((n)=>!previous.contains(n.id))) { _present(n); }}
      _inboxLoaded=true;
      changed();
    }, onError: (Object e) => set(() => toast = backendError(e))));
  }

  void receiveLiveOrders(String account,Iterable<Map<String,dynamic>> orders,{bool fromCache=false}){
    if(_disposed||liveUid!=account)return;
    if(!fromCache)liveOrdersLoaded=true;
    final previousId=current.id,previousStatus=liveOrders[current.id]?['status'];
    liveOrders..clear()..addAll({for(final order in orders)order['id'] as String:_withLocal(order)});
    _rebuildQueue();_applyEarnings();
    if(!fromCache&&_offlineRestoredFor!=account)unawaited(_restoreOffline(account));
    if(['onTheWay','washing'].contains(previousStatus)&&liveOrders[previousId]?['status']=='cancelled'){
      _workflowOrderId=previousId;
      noShowCancelled=liveOrders[previousId]?['cancellationReason']=='slotExpired';noShowPlate=liveOrders[previousId]?['plate']??'';
      scheduleMicrotask((){if(liveUid==account)onJobCancelled?.call(previousId,liveOrders[previousId]?['cancellationReason']??'customerCancelled');});
    }
    changed();
  }
  void refreshOpenOffers() {
    if (isLive && online && liveUid.isNotEmpty) unawaited(_presence.refresh());
  }

  void _applyLiveOffers(){
      _nextOfferExpiry?.cancel();
      offerExpiry.clear();
      offerOutcomes.clear();
      liveOffers=[for(final data in _offerFeed.pending(DateTime.now()))_offerJob(data)];
      // OP-PAYROLL (7 Dec): a payroll Captain gets planned jobs only, never open job offers.
      if(liveCaptain['employment']=='payroll')liveOffers=[];
      for (final data in _offerFeed.records) {
        final at = _date(data['expiresAt']);
        if (at != null) offerExpiry[data['orderId'] as String] = at;
        final status=data['status'];
        offerOutcomes[data['orderId'] as String] = status=='withdrawn'
            ? (data['closedReason']=='assigned'?'taken':data['closedReason']=='cancelled'?'cancelled':'unavailable')
            : status=='accepted'?'accepted':status=='rejected'?'rejected':'pending';
      }
      if (liveOffers.isNotEmpty) {
        final next = liveOffers.map((j) => offerExpiry[j.id]!).reduce((a,b) => a.isBefore(b) ? a : b);
        _nextOfferExpiry = Timer(next.difference(DateTime.now()), _applyLiveOffers);
      }
      changed();
      onOffersChanged?.call();
  }

  DateTime? _date(dynamic v) => v == null ? null : (v.toDate() as DateTime).toLocal();
  String _societyName(dynamic id) => (liveConfig['societies'] as List? ?? []).where((s) => s['id'] == id).firstOrNull?['name'] as String? ?? '$id';
  String _window(int a, int b) => '$a–$b';

  /// Uploads and payout details follow the server. Submission is not training proof.
  void _applySteps() {
    videosWatched=liveCaptain['trainingVersion']==liveConfig['training']?['version']?(liveCaptain['trainingVideos'] as List? ?? []).length:0;
    final submitted = kycStatus == 'underReview' || kycStatus == 'approved' || liveCaptain['approved'] == true;
    steps = {
      if(hasServiceArea) KycStep.area: KycState.done,
      if (kycUploaded.contains('aadhaar') || submitted) KycStep.aadhaar: KycState.done,
      if (kycUploaded.contains('selfie') || submitted) KycStep.photo: KycState.done,
      if (liveCaptain['payout'] != null || (kycUploaded.contains('bank') && upi.isNotEmpty) || submitted) KycStep.bank: KycState.done,
      if (liveCaptain['trainingVersion']==liveConfig['training']?['version'] && liveCaptain['trainingCompletedAt'] != null) KycStep.training: KycState.done,
      if (liveCaptain['trainingVersion']==liveConfig['training']?['version'] && liveCaptain['quizPassedAt'] != null) KycStep.quiz: KycState.done,
    };
    if (kycStatus == 'changesRequested') {
      final issues=liveCaptain['reviewIssues'] as List? ?? ['aadhaar'];
      for(final issue in issues) {
        final step=switch(issue){'selfie'=>KycStep.photo,'payout'=>KycStep.bank,_=>KycStep.aadhaar};
        steps[step]=KycState.problem;
      }
    }
    for (final s in testSkipped) {
      steps[s] = KycState.done;
    }
  }

  /// A job the team planned: a payroll job, or an app booking assigned to a payroll Captain.
  static bool isTeamJob(Map o) => o['operatingModel'] == 'payroll' || o['captainEmployment'] == 'payroll';

  WashType _wash(dynamic w) => switch (w) { 'dryDusting' => WashType.dryDusting, 'wetOutsideDryInside' => WashType.wetOutsideDryInside, _ => WashType.wetOutside };

  /// 6 Dec (Aman): earliest first; among bookings whose windows overlap, the one nearest
  /// to where the Captain is (or the previous car) goes first. Times are never changed.
  List<Map<String, dynamic>> jobRoute(List<Map<String, dynamic>> orders, dynamic from) {
    DateTime t(Map o, String k) => _date(o[k]) ?? DateTime.now();
    // 15 Dec 2026 (Aman, audit A09): payroll jobs follow the admin's day plan exactly
    // (planned time, then plan order), not the customer's window or distance.
    // 15 Dec 2026: a paid app booking given to a payroll Captain joins the same planned day.
    if (orders.isNotEmpty && orders.every(isTeamJob)) {
      int planned(Map o) => (o['plannedMinute'] as num?)?.toInt() ?? ((o['plannedHour'] as num?)?.toInt() ?? (o['startHour'] as num? ?? 0).toInt()) * 60;
      return [...orders]..sort((a, b) {
        final day = (a['day'] as String? ?? '').compareTo(b['day'] as String? ?? '');
        if (day != 0) return day;
        final at = planned(a).compareTo(planned(b));
        if (at != 0) return at;
        return ((a['planSeq'] as num?) ?? 999).compareTo((b['planSeq'] as num?) ?? 999);
      });
    }
    final sorted = [...orders]..sort((a, b) => t(a, 'slotStart').compareTo(t(b, 'slotStart')));
    (double, double)? at(dynamic p) => p is Map && p['latitude'] is num && p['longitude'] is num ? ((p['latitude'] as num).toDouble(), (p['longitude'] as num).toDouble()) : null;
    double gap((double, double)? a, (double, double)? b) {
      if (a == null || b == null) return 0;
      final dx = (a.$2 - b.$2) * math.cos(a.$1 * math.pi / 180), dy = a.$1 - b.$1;
      return dx * dx + dy * dy;
    }
    final out = <Map<String, dynamic>>[], left = [...sorted];
    var here = at(from);
    while (left.isNotEmpty) {
      final first = left.first, closes = t(first, 'slotEnd');
      final overlap = left.where((o) => identical(o, first) || t(o, 'slotStart').isBefore(closes)).toList();
      overlap.sort((a, b) => gap(here, at(a['coverageLocation'] ?? a['vehiclePosition'])).compareTo(gap(here, at(b['coverageLocation'] ?? b['vehiclePosition']))));
      final next = overlap.first;
      out.add(next);
      left.remove(next);
      here = at(next['coverageLocation'] ?? next['vehiclePosition']) ?? here;
    }
    return out;
  }

  Job _orderJob(Map<String, dynamic> o, JobStatus status) {
    final extras = JobExtras.fromOrder(o), slot = _date(o['slotStart']) ?? DateTime.now(), end = _date(o['slotEnd']) ?? slot;
    // 6 Dec (Aman): the customer's exact booked start, when given, not the rounded hour.
    // 15 Dec 2026: a payroll job shows the time the admin planned it for.
    final plannedAt = isTeamJob(o) ? (o['plannedMinute'] as num?)?.toInt() ?? ((o['plannedHour'] as num?)?.toInt() == null ? null : (o['plannedHour'] as num).toInt() * 60) : null;
    final startMinute = plannedAt ?? extras.startMinute;
    final start = startMinute == null ? slot : DateTime(slot.year, slot.month, slot.day).add(Duration(minutes: startMinute));
    final day = startOfDay(start).difference(startOfDay(DateTime.now())).inDays;
    return Job(
      id: o['id'] as String,
      plate: Fmt.plate(o['plate'] as String? ?? ''),
      type: o['vehicleName'] as String? ?? '',
      isBike: o['vehicleKind'] == 'bike' || o['vehicleBaseKind'] == 'bike',
      pay: (o['captainPayPaise'] as num? ?? 0) / 100,
      tower: o['tower'] as String? ?? '',
      floor: o['floor'] as String? ?? '',
      slot: o['parking'] as String? ?? '',
      window: _window(plannedAt != null ? slot.hour : start.hour, end.hour),
      time: '${start.hour}:${start.minute.toString().padLeft(2,'0')}',
      distance: o['distanceMetres'] is num ? (o['distanceMetres'] as num)>=1000?'${((o['distanceMetres'] as num)/1000).toStringAsFixed(1)} km':'${(o['distanceMetres'] as num).round()} m' : '—',
      status: status,
      reachBy: Fmt.time(start),
      finishBy: Fmt.time(end),
      owner: o['customerFirstName'] as String? ?? '',
      society: o['societyName'] as String? ?? '',
      wash: _wash(o['washKind']),
      area: o['area'] as String? ?? '',
      windows: [for (final w in o['requestedWindows'] as List? ?? o['windows'] as List? ?? []) _window((w['startHour'] as num).toInt(), (w['endHour'] as num).toInt())],
      flexible: o['anyTime'] == true,
      // 18 Dec 2026 (Aman): an earlier day's job no longer shows in Today's plan (it showed
      // finished and never-started jobs from past days as today's). Only a job the Captain has
      // already started and not finished stays on today, so it can be completed.
      day: day >= 0 ? day : (status != JobStatus.done && o['status'] != 'cancelled' && (o['status'] == 'washing' || o['arrivedAt'] != null)) ? 0 : -1,
      typedAddress: o['manualAddress'] == true,
      pincode: o['pincode'] as String? ?? '',
      cancelled: o['status'] == 'cancelled',
    )..extras = extras;
  }

  // Offers hide plate, tower and parking until accepted (P0: confirm with the design), so they show a dash.
  Job _offerJob(Map<String, dynamic> o) => _orderJob({'plate': '—', 'tower': '—', 'floor': '—', ...o, 'id': o['orderId']}, JobStatus.next);

  void _rebuildQueue() {
    final orders = jobRoute(liveOrders.values.toList(), liveCaptain['position']);
    // 18 Dec 2026: a job from an earlier day that was never started is not the current job.
    final today0 = startOfDay(DateTime.now());
    bool stale(Map<String, dynamic> o) => o['status'] != 'washing' && o['arrivedAt'] == null && (_date(o['slotEnd'])?.isBefore(today0) ?? false);
    final active = orders.where((o) => ['onTheWay', 'washing'].contains(o['status']) && !stale(o) && (_opened(o) || !(_date(o['slotStart'])?.isAfter(DateTime.now()) ?? false))).firstOrNull;
    queue = [
      for (final o in orders)
        _orderJob(
          o,
          ['photosReady', 'approved', 'disputed', 'disputeUpheld'].contains(o['status'])
              ? JobStatus.done
              : o['id'] == active?['id']
              ? JobStatus.now
              : JobStatus.next,
        ),
    ];
    final cur = queue.where((j) => j.id==_workflowOrderId).firstOrNull ?? queue.where((j) => j.status == JobStatus.now).firstOrNull;
    final o = cur == null ? null : liveOrders[cur.id];
    jobLate=(o?['runningLateMinutes'] as num? ?? 0)>0;
    slotEnded=o!=null&&o['status']=='onTheWay'&&(_date(o['slotEnd'])?.isBefore(DateTime.now())??false);
    ownerNoteHeard=o?['noteHeard']==true;
    if(_shotJobId!=cur?.id){_shotJobId=cur?.id;shots.clear();_evidenceVersions.clear();}
    final evidence = o?['evidence'] as Map? ?? {};
    final prefix='${cur?.id??''}/';
    for(final e in _evidenceUploads.entries.entries){if(e.key.startsWith(prefix))shots[e.key.substring(prefix.length)]=e.value.bytes;}
    beforeDone = {for (var i = 0; i < 4; i++) if (evidence['before_$i'] != null||_evidenceUploads.entries.containsKey('${prefix}before_$i')) i};
    afterDone = {for (var i = 0; i < 4; i++) if (evidence['after_$i'] != null||_evidenceUploads.entries.containsKey('${prefix}after_$i')) i};
    if(cur!=null){
      final jobId=cur.id,account=liveUid;
      for(final e in evidence.entries){final path=e.value['path'] as String?,version='${e.value['path']}:${e.value['uploadedAt']}';
        if(path==null||_evidenceVersions[e.key]==version||_evidenceUploads.entries.containsKey('$jobId/${e.key}'))continue;
        _evidenceVersions[e.key]=version;
        live!.photo(path).then((bytes){if(liveUid==account&&_shotJobId==jobId&&bytes!=null){shots[e.key]=bytes;changed();}}).catchError((Object _){_evidenceVersions.remove(e.key);});
      }
    }
  }

  void _applyEarnings() {
    final today = startOfDay(DateTime.now());
    final todays = liveEarnings.where((e) => (e['paymentMode']??'test')==(liveCaptain['paymentMode']??'test') && !(_date(e['createdAt']) ?? _date(e['updatedAt']) ?? DateTime(2000)).isBefore(today)).toList();
    num sum(Iterable<Map<String, dynamic>> l) => l.fold<int>(0, (a, e) => a + (e['amount'] as num? ?? 0).toInt()) / 100;
    earnedToday = sum(todays.where((e) => ['approved','awaitingApproval'].contains(e['status'])));
    approvedToday = sum(todays.where((e) => e['status'] == 'approved'));
    waitingToday = sum(todays.where((e) => e['status'] == 'awaitingApproval'));
    jobsToday = liveOrders.values.where((o)=>(o['paymentMode']??'test')==(liveCaptain['paymentMode']??'test') && o['day']==DateTime.now().toIso8601String().substring(0,10) && o['status']!='cancelled').length;
  }

  /// This week's earnings (live), in rupees: (total, approved, waiting).
  (num, num, num) get weekMoney {
    final from = startOfDay(DateTime.now()).subtract(Duration(days: DateTime.now().weekday - 1));
    final week = liveEarnings.where((e) => (e['paymentMode']??'test')==(liveCaptain['paymentMode']??'test') && !(_date(e['createdAt']) ?? _date(e['updatedAt']) ?? DateTime(2000)).isBefore(from));
    num sum(Iterable<Map<String, dynamic>> l) => l.fold<int>(0, (a, e) => a + (e['amount'] as num? ?? 0).toInt()) / 100;
    return (sum(week.where((e) => ['approved','awaitingApproval'].contains(e['status']))), sum(week.where((e) => e['status'] == 'approved')), sum(week.where((e) => e['status'] == 'awaitingApproval')));
  }

  /// Earnings the owner disputed (live), newest first.
  List<Map<String, dynamic>> get heldEarnings => liveEarnings.where((e) => e['status'] == 'onHold' && (e['paymentMode']??'test')==(liveCaptain['paymentMode']??'test')).toList();

  final Set<String> _deletedNotifs = {};
  WNotif _liveNotif(String id, Map<String, dynamic> d) {
    final o = liveOrders[d['orderId']];
    final kind = switch (d['kind']) {
      'approved' => WNotifKind.washApproved,
      'cancelled' => WNotifKind.ownerCancelledEarly,
      'disputed' => WNotifKind.problemReported,
      'payoutSent' => WNotifKind.payoutSent,
      'upiChanged' => WNotifKind.upiChanged,
      'phoneChanged' => WNotifKind.phoneChanged,
      'applicationReview' => WNotifKind.applicationReview,
      'slotEnded' => WNotifKind.slotEnded,
      'vehicleHelpAnswered' => WNotifKind.vehicleHelpAnswered,
      'levelUp'=>WNotifKind.levelUp,
      'probation'=>WNotifKind.probation,
      'blocked'=>WNotifKind.blocked,
      'planChanged'=>WNotifKind.planChanged,
      _ => WNotifKind.newJob,
    };
    return WNotif(
      id: id,
      kind: kind,
      date: _date(d['createdAt']) ?? DateTime.now(),
      jobId: d['orderId'] as String?,
      payoutId: d['payoutId'] as String?,
      plate: Fmt.plate(o?['plate'] as String? ?? d['plate'] as String? ?? ''),
      amount: (d['amount'] as num? ?? o?['captainPayPaise'] as num? ?? 0) / 100,
      read: d['read'] == true,
      reviewTitle: d['kind']=='applicationReview'?d['title'] as String?:null,
      reviewBody: d['kind']=='applicationReview'?d['body'] as String?:null,
      change: d['change'] as String?, day: d['day'] as String?, minute: (d['plannedMinute'] as num?)?.toInt(),
    );
  }

  /// Societies to pick from: the live catalogue, or the sample list.
  List<Society> get societyChoices => isLive
      ? [for (final s in liveConfig['societies'] as List? ?? []) if (s['active'] == true) Society(s['name'] as String, s['area'] as String? ?? '', 0)]
      : Society.all;

  /// An actual, recent match only; an approved society is not proof of location.
  String get hereSociety => isLive ? (DateTime.now().difference(_date(liveCaptain['position']?['updatedAt'])??DateTime(2000)).inMinutes<5 && liveCaptain['locationSocietyId']!=null ? _societyName(liveCaptain['locationSocietyId']) : '') : Society.current.name;

  /// Live: photos taken on this phone for the current job, shown in the designed photo boxes.
  final Map<String, Uint8List> shots = {};
  late final _evidenceUploads=EvidenceUploads((){if(!_disposed)changed();},autoRetry:isNetworkError,onDone:(k){unawaited(_disk?.dropCapture(k));});
  /// 6 Dec (Aman): job steps saved on the phone and sent in order (offline_work.dart).
  late final stepQueue=StepQueue(send:_sendStep,changed:(){if(!_disposed){_reapplyLocal();changed();}},onRefused:_stepRefused);
  OfflineDisk? _disk;
  String? _offlineRestoredFor;
  /// No network right now: something is waiting to be sent.
  bool get offline=>stepQueue.waitingForNetwork||_evidenceUploads.entries.values.any((e)=>e.waiting&&e.state==EvidenceSendState.uploading);
  /// Steps or photos still to send.
  bool get syncPending=>stepQueue.steps.isNotEmpty||_evidenceUploads.entries.values.any((e)=>e.state==EvidenceSendState.uploading);
  void Function(String orderId,String message)? onStepRefused;
  EvidenceSendState? evidenceSendState(bool after,int side)=>_evidenceUploads.entries['${current.id}/${after?'after':'before'}_$side']?.state;
  void queueEvidence({required bool after,required int side,required Uint8List bytes}){
    final jobId=current.id,account=liveUid,key='${after?'after':'before'}_$side';
    if(jobId.isEmpty)throw StateError('Open your assigned job first.');
    shots[key]=bytes;
    (after?afterDone:beforeDone).add(side);
    _addEvidence(account,jobId,key,bytes);
    unawaited(_disk?.saveCapture('$jobId/$key',bytes));
    _reapplyLocal();
  }
  void _addEvidence(String account,String jobId,String key,Uint8List bytes){
    final side=int.tryParse(key.split('_').last)??0,after=key.startsWith('after');
    _evidenceUploads.add('$jobId/$key',bytes,() async {
      if(liveUid!=account||_disposed)throw StateError('This account changed. Reopen the job.');
      // The server takes after photos only once the wash has started.
      if(after)await _stepsSent(jobId,const ['arrived','start']);
      await live!.uploadEvidence(orderId:jobId,after:after,side:side,bytes:bytes);
    });
  }
  /// 6 Dec (Aman): the job selfie is kept and sent in the background; the Captain
  /// goes straight on to the before photos.
  void queueIdentity(Uint8List bytes){
    final jobId=current.id,account=liveUid;
    if(jobId.isEmpty)throw StateError('Open your assigned job first.');
    _addIdentity(account,jobId,bytes);
    unawaited(_disk?.saveCapture('$jobId/identity',bytes));
    _reapplyLocal();changed();
  }
  void _addIdentity(String account,String jobId,Uint8List bytes){
    final key='$jobId/identity';
    if(_evidenceUploads.entries[key]?.pending!=null)return;
    _evidenceUploads.add(key,bytes,() async {
      if(liveUid!=account||_disposed)throw StateError('This account changed. Reopen the job.');
      // The server takes the selfie only after arrival.
      await _stepsSent(jobId,const ['arrived']);
      final result=await live!.verifyCaptainIdentity(jobId,bytes);
      if(result['verified']!=true)throw StateError(result['message'] as String? ?? 'The photo didn’t upload. Try again.');
    });
  }

  /// Waits while any of these steps for the job are still to be sent.
  Future<void> _stepsSent(String jobId,List<String> actions) async {
    while(!_disposed&&stepQueue.steps.any((st)=>st.jobId==jobId&&actions.contains(st.action))){
      await Future<void>.delayed(const Duration(milliseconds:700));
    }
  }

  /// Local, not-yet-confirmed changes laid over the server's copy of each job.
  Map<String,dynamic> _withLocal(Map<String,dynamic> o){
    final id=o['id'] as String?;
    if(id==null)return o;
    var out=o;
    Map<String,dynamic> w()=>identical(out,o)?(out={...o}):out;
    bool queued(String key){final e=_evidenceUploads.entries['$id/$key'];return e!=null&&e.state!=EvidenceSendState.failed;}
    if(queued('identity')&&o['identityStatus']!='verified')w()['identityStatus']='verified';
    for(final stage in const ['before','after']){
      for(var i=0;i<4;i++){
        final k='${stage}_$i',evidence=o['evidence'] as Map?;
        if(queued(k)&&evidence?[k]==null){final m=w();m['evidence']={...(m['evidence'] as Map? ?? {}),k:{'path':'local'}};}
      }
    }
    for(final st in stepQueue.steps.where((s)=>s.jobId==id)){
      switch(st.action){
        case 'arrived': if(o['arrivedAt']==null)w()['arrivedAt']=_LocalTime(st.tappedAt);
        case 'noteHeard': w()['noteHeard']=true;
        case 'start': if(o['status']=='onTheWay'){w()['status']='washing';w()['startedAt']=_LocalTime(st.tappedAt);}
        case 'finish': if(o['status']=='washing'||out['status']=='washing')w()['status']='photosReady';
      }
    }
    return out;
  }
  void _reapplyLocal(){
    if(!isLive)return;
    for(final id in liveOrders.keys.toList()){liveOrders[id]=_withLocal(liveOrders[id]!);}
    _rebuildQueue();
  }
  Future<void> _sendStep(PendingStep st) async {
    final account=liveUid;
    if(_disposed||account.isEmpty)throw StateError('Signed out.');
    // Photos first: the server checks them before Start and Finish.
    final keys=[if(st.action=='start')...['identity',for(var i=0;i<4;i++)'before_$i'],if(st.action=='finish')for(var i=0;i<4;i++)'after_$i'];
    for(final k in keys){
      final e=_evidenceUploads.entries['${st.jobId}/$k'];
      if(e==null)continue;
      if(e.state!=EvidenceSendState.failed)await e.pending;
      if(e.state!=EvidenceSendState.failed)continue;
      // 6 Dec: the selfie is only a record. If it didn't go through, the step still goes
      // to the server, which decides whether it needs one.
      if(k=='identity')continue;
      // Say which photo and the server's own reason, so it can be retaken.
      final side=int.tryParse(k.split('_').last)??0,stage=k.startsWith('after')?'After':'Before';
      final reason=e.error==null?'it didn’t upload':(e.error is StateError?(e.error as StateError).message:backendError(e.error!));
      throw StateError('$stage photo (${const ['Front','Back','Left','Right'][side]}) wasn’t accepted: $reason Retake it to continue.');
    }
    if(st.checkFirst){
      final r=await live!.reviewWashPhotos(st.jobId,aiAllowed:true);
      if((r['issues'] as List? ?? []).isNotEmpty)throw StateError('The photo check found something. Have a look at the after photos before sending.');
    }
    await live!.call('updateWashProgress',{'orderId':st.jobId,'action':st.action,'tappedAt':st.tappedAt,if(st.early)'early':true,
      if(st.action=='finish')'acknowledgePhotoIssues':st.acknowledge,
      if(st.action=='finish'&&st.skipPhotoAi)...{'skipPhotoAi':true,'aiPhotoConsent':false,'aiPhotoConsentVersion':aiPhotoConsentVersion}});
  }
  void _stepRefused(PendingStep st,Object error){
    if(_disposed)return;
    final message=error is StateError?error.message:backendError(error);
    _reapplyLocal();
    set(()=>toast=message);
    if(st.jobId==current.id)onStepRefused?.call(st.jobId,message);
  }
  Future<void> _restoreOffline(String account) async {
    if(_offlineRestoredFor==account)return;
    _offlineRestoredFor=account;
    final disk=OfflineDisk(account);
    _disk=disk;stepQueue.disk=disk;
    final (captures,saved)=await disk.restore();
    if(_disposed||liveUid!=account)return;
    const active=['onTheWay','washing'];
    for(final e in captures.entries){
      final parts=e.key.split('/');
      if(parts.length!=2||!active.contains(liveOrders[parts[0]]?['status'])){unawaited(disk.dropCapture(e.key));continue;}
      if(parts[1]=='identity'){_addIdentity(account,parts[0],e.value);}
      else if(_evidenceUploads.entries[e.key]==null){_addEvidence(account,parts[0],parts[1],e.value);shots[parts[1]]=e.value;}
    }
    stepQueue.restore([for(final st in saved)if(liveOrders.containsKey(st.jobId))st]);
    _reapplyLocal();changed();
  }
  Future<void> retryEvidence(bool after,int side)=>_call(()=>_evidenceUploads.retry('${current.id}/${after?'after':'before'}_$side'));
  Future<void> flushEvidence(bool after)=>_call(()=>_evidenceUploads.flush([for(var i=0;i<4;i++)'${current.id}/${after?'after':'before'}_$i']));

  /// Order data behind a job (evidence, arrival) or null in the sample app.
  Map<String, dynamic>? liveOrder(String id) => liveOrders[id];
  bool get currentArrived => liveOrders[current.id]?['arrivedAt'] != null;

  Future<T> _call<T>(Future<T> Function() f) async {
    try {
      return await f();
    } catch (e) {
      set(() => toast = e is MediaAccessException ? e.message : backendError(e));
      rethrow;
    }
  }

  Future<void> liveRequestOtp(String number) => _call(() => live!.requestOtp(number));
  Future<bool> liveVerifyOtp(String code) async {
    const enteredName='';
    final result=await _call(()=>live!.verifyOtp(code,role:'captain'));
    _bindLive(live!.uid!);
    phone=live!.verifiedPhone!.replaceFirst('+91','');
    name=result['name'] as String? ?? enteredName;
    // 13 Nov: the application needs the name on the Captain profile itself; if that is
    // missing (older accounts), ask for it now instead of failing at "I agree".
    var needsName=result['needsName']==true;
    if(!needsName){
      try{name=await live!.captainProfileName();needsName=name.trim().length<2;}catch(_){/* Server still checks. */}
    }
    changed();return needsName;
  }
  /// The Captain profile has a usable name (the application needs it).
  bool get hasProfileName => name.trim().length >= 2;

  Future<void> completeLiveRegistration(String value) async {
    await _call(()=>live!.completeRegistration('captain',value));
    name=value;registered=true;exploring=true;changed();
  }
  Future<void> liveSetOnline(bool on) => _call(() => live!.call('setCaptainOnline', {'online': on}));
  Future<void> liveClaim(String orderId) => _call(() => live!.call('claimJob', {'orderId': orderId}));
  Future<void> liveReject(String orderId) => _call(() => live!.call('rejectJob', {'orderId': orderId}));
  List<Map<String,dynamic>> get photoReviewIssues=>[for(final i in liveOrder(current.id)?['photoReview']?['issues'] as List? ?? [])Map<String,dynamic>.from(i as Map)];
  int get photoReviewSide=>photoReviewIssues.firstOrNull?['side'] as int? ?? 0;
  bool get customerAllowsPhotoAi {
    final consent=liveOrder(current.id)?['aiPhotoConsent']?['customer'];
    return consent is Map && consent['allowed']==true && consent['version']==aiPhotoConsentVersion;
  }
  Future<List<dynamic>> liveCheckPhotos({bool aiAllowed=false})=>_call(()async{
    await flushEvidence(true);
    final id=current.id,result=await live!.reviewWashPhotos(current.id,aiAllowed:aiAllowed);
    if(liveOrders[id]!=null){liveOrders[id]!['photoReview']={...liveOrders[id]!['photoReview'] as Map? ?? {},'status':result['status'],'issues':result['issues']??[]};changed();}
    return result['issues'] as List? ?? [];
  });
  /// 6 Dec (Aman): a new job rings with the loud WashKrew tone (or Normal / Off) and a
  /// strong vibration, until the alert is answered.
  void ringJob() {
    Device.buzz(true);
    final tone = notifPrefs.jobAlertSound;
    if (tone != 'off') Device.startJobRing(loud: tone == 'loud');
  }

  /// 6 Dec (Aman): jobs the Captain chose to start before their window (after the warning).
  final Set<String> earlyOk = {};
  bool _opened(Map<String, dynamic> o) => o['arrivedAt'] != null || o['startedEarly'] == true || earlyOk.contains(o['id']);
  /// The booked window hasn't opened yet: null when it has, else its start.
  DateTime? opensAt(String id) { final s = _date(liveOrders[id]?['slotStart']); return s != null && s.isAfter(DateTime.now()) ? s : null; }
  /// 6 Dec (Aman): a step is saved on the phone and applied at once; it is sent in the
  /// background, in order, after that job's photos (StepQueue). A refusal from the server
  /// comes back as a message and the job returns to where the server has it.
  Future<void> liveProgress(String action,{bool acknowledgePhotoIssues=false,bool skipPhotoAi=false,bool checkFirst=false}) async {
    final orderId=current.id;
    if(orderId.isEmpty)throw StateError('Open your assigned job first.');
    _workflowOrderId=orderId;
    if(stepQueue.pendingFor(orderId,action))return;
    stepQueue.add(PendingStep(jobId:orderId,action:action,tappedAt:DateTime.now().millisecondsSinceEpoch,early:earlyOk.contains(orderId)||opensAt(orderId)!=null,skipPhotoAi:skipPhotoAi,acknowledge:acknowledgePhotoIssues,checkFirst:checkFirst));
    _reapplyLocal();changed();
  }
  Future<void> liveVehicleHelp(String reason)=>_call(()=>live!.call('updateVehicleHelp',{'orderId':current.id,'action':'request','value':reason}));
  Future<void> liveEvidence({required bool after, required int side, required Uint8List bytes}) =>
      _call(() => live!.uploadEvidence(orderId: current.id, after: after, side: side, bytes: bytes));
  Future<void> liveUploadKyc(String kind, Uint8List bytes) async {
    final generation=_accountGeneration;
    await _call(() => live!.uploadKyc(kind, bytes));
    if(!_accountActive || generation!=_accountGeneration)return;
    set(() {
      kycUploaded = {...kycUploaded, kind};
      _applySteps();
    });
  }
  Future<void> liveSavePayout({String? upi,String? accountNumber})=>_call(()=>live!.call('saveCaptainPayout',{'method':accountNumber==null?'upi':'bank',if(accountNumber==null)'upi':upi,if(accountNumber!=null)'accountNumber':accountNumber.replaceAll(' ','')}));

  /// Rules accepted: send the application for review (societies from "Where I work", else all).
  Future<void> liveSubmitApplication() {
    final all = [for (final s in liveConfig['societies'] as List? ?? []) if (s['active'] == true) s];
    final chosen = all.where((s) => chosenSocieties.contains(s['name'])).toList();
    return _call(() => live!.call('submitCaptainApplication', {'societyIds': [for (final s in chosen.isEmpty ? all : chosen) s['id']], 'upi': upi.trim()}));
  }

  Future<void> liveSaveWorkPreferences(WorkMode mode,int radius,Set<String> societies,String place,List<WorkSlot> slots)async{
    final config=liveConfig['societies'] as List? ?? [];
    if(mode==WorkMode.radius){final p=await live!.currentPosition();await live!.call('setCaptainPosition',{'latitude':p.latitude,'longitude':p.longitude});}
    // Legacy windows remain for older installed clients. Exact slots govern matching.
    final chosen=serverWindowsFor(slots);
    await _call(()=>live!.call('setCaptainPreferences',{'workingSlots':[for(final s in mergeSlots(slots)){'startMinute':s.$1,'endMinute':s.$2}],'workingWindows':[for(final w in chosen){'startHour':w.$1,'endHour':w.$2}],'areaPreference':{'mode':mode.name,if(mode==WorkMode.radius)'radiusKm':radius,if(mode==WorkMode.place)'place':place,if(mode==WorkMode.societies)'societyIds':[for(final s in config)if(societies.contains(s['name']))s['id']]}}));
  }

  Future<void> liveSignOut() async {
    if (online) await live!.call('setCaptainOnline', {'online': false}).catchError((Object _) => <String, dynamic>{});
    await live!.signOut();
  }

  @override
  void dispose() {
    _disposed=true;liveUid='';
    _recovery?.dispose();
    _referrals?.dispose();
    _customerReferralPreview?.dispose();_presence.clear();_evidenceUploads.clear();stepQueue.stop();
    _nextOfferExpiry?.cancel();
    _heartbeat?.cancel();
    _locationTimer?.cancel();
    _preferenceSave?.cancel();
    for (final s in [..._liveSubs, ..._accountSubs]) {
      s.cancel();
    }
    super.dispose();
  }

  /// The captain reached the car in time: no penalty.
  void captainArrived() {
    _noShowJob?.cancel();
    _noShowJob = null;
    jobLate = false;
    slotEnded = false;
    notifyListeners();
  }
}

/// Plan alerts: open that job (it becomes the current one if it wasn't).
String? _openPlanJob(WNotif n, CaptainStore store, WRouterC router) {
  final j = store.queue.where((x) => x.id == n.jobId).firstOrNull;
  if (j == null || j.status == JobStatus.done) return store.t('This job has moved on.', 'यह काम आगे बढ़ चुका है।', 'ఈ పని ముందుకు వెళ్ళింది.');
  if (j.status == JobStatus.next) store.startJob(j.id);
  if(store.isLive){store.resumeWork(router,orderId:j.id);}else{router.go(N.goToVehicle);}
  return null;
}

/// Where a tapped notification goes, with the "moved on" / "gone" edge cases. Returns an info message, if any.
String? openWNotif(WNotif n, CaptainStore store, WRouterC router) {
  store.markRead(n.id);
  store.set(() => store.liveBanner = null);
  final isCurrent = n.jobId != null && store.queue.any((j) => j.id == n.jobId && j.status == JobStatus.now);
  switch (n.kind) {
    case WNotifKind.newJob:
      if(store.isLive&&n.jobId!=null){
        if(store.liveOrders.containsKey(n.jobId)){
          if(store.resumeWork(router,orderId:n.jobId))return null;
        }else if(store.online&&store.monthlyOffers.any((o)=>o.id==n.jobId)){
          store.openMonthlyId=n.jobId;router.push(const R(N.monthlyAlert));return null;
        }else if(store.online&&store.liveOffers.any((j)=>j.id==n.jobId)){
          router.push(const R(N.jobAlert));return null;
        }
        if (!store.offerOutcomes.containsKey(n.jobId)) {
          router.push(const R(N.openJobs));
          return null;
        }
        return store.t('This job is no longer available.', 'यह काम अब उपलब्ध नहीं है।', 'ఈ పని ఇప్పుడు అందుబాటులో లేదు.');
      }
      if (!store.online || !store.queue.any((j) => j.id == n.jobId && j.status != JobStatus.done)) {
        return store.t('This job is no longer available.', 'यह काम अब उपलब्ध नहीं है।', 'ఈ పని ఇప్పుడు అందుబాటులో లేదు.');
      }
      router.push(const R(N.jobAlert));
    case WNotifKind.jobTaken:
      return null;
    case WNotifKind.ownerCancelled || WNotifKind.ownerCancelledEarly:
      // Already handled when it happened: show the plan, where the job is struck through.
      router.home();
    case WNotifKind.windowOpen || WNotifKind.finishSoon:
      return _openPlanJob(n, store, router);
    case WNotifKind.runningLate when !isCurrent:
      return _openPlanJob(n, store, router);
    case WNotifKind.gatePassReady || WNotifKind.vehicleHelpAnswered || WNotifKind.runningLate || WNotifKind.slotEnded:
      if (!isCurrent || (store.noShowCancelled && n.kind != WNotifKind.gatePassReady)) {
        return store.t('This job has moved on.', 'यह काम आगे बढ़ चुका है।', 'ఈ పని ముందుకు వెళ్ళింది.');
      }
      if(store.isLive){store.resumeWork(router,orderId:n.jobId);}else{router.go(N.goToVehicle);}
    case WNotifKind.noShowPenalty:
      router.go(N.noShowCancelled);
    case WNotifKind.washApproved:
      router.home();router.tab=2;
    case WNotifKind.payoutSent:
      store.selectedPayoutId=n.payoutId;
      router.go(N.payoutDetail);
    case WNotifKind.problemReported:
      store.selectedHeldOrderId=n.jobId;
      router.go(N.payoutHeld);
    case WNotifKind.levelUp:
      router.go(N.level);
    case WNotifKind.probation:
      router.go(N.probationExtended);
    case WNotifKind.blocked:
      router.go(N.blocked);
    case WNotifKind.phoneChanged || WNotifKind.upiChanged:
      router.home();
      router.tab = 3;
    case WNotifKind.planChanged:
      router.home();
    case WNotifKind.applicationReview:
      if(store.kycStatus=='changesRequested') {router.go(N.steps);} else {router.home();}
  }
  return null;
}

class CaptainScope extends InheritedNotifier<Listenable> {
  CaptainScope({super.key, required this.store, required this.router, required super.child}) : super(notifier: Listenable.merge([store, router]));
  final CaptainStore store;
  final WRouterC router;
  static CaptainScope of(BuildContext c) => c.dependOnInheritedWidgetOfExactType<CaptainScope>()!;
}

extension CaptainContext on BuildContext {
  CaptainStore get store => CaptainScope.of(this).store;
  WRouterC get router => CaptainScope.of(this).router;
}


/// A time recorded on this phone, read like a Firestore Timestamp (toDate()).
class _LocalTime {
  const _LocalTime(this.ms);
  final int ms;
  DateTime toDate() => DateTime.fromMillisecondsSinceEpoch(ms);
}

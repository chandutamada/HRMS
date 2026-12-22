import 'package:dio/dio.dart';
import 'package:flutter/services.dart';
import 'api_service.dart';
import 'location_service.dart';

class DeviceIdentity {
  final String deviceId;
  final String publicKeyPem;
  final String deviceModel;
  final String osVersion;

  DeviceIdentity({
    required this.deviceId,
    required this.publicKeyPem,
    required this.deviceModel,
    required this.osVersion,
  });
}

class DeviceSecurityService {
  static final DeviceSecurityService _instance = DeviceSecurityService._internal();
  factory DeviceSecurityService() => _instance;
  DeviceSecurityService._internal();

  static const MethodChannel _channel = MethodChannel('com.hrms.mobile/device_security');

  DeviceIdentity? _cachedIdentity;
  bool _registeredThisSession = false;
  bool _faceEnrolledVerified = false;

  Future<DeviceIdentity> getOrCreateIdentity() async {
    if (_cachedIdentity != null) return _cachedIdentity!;

    final map = await _channel.invokeMapMethod<String, dynamic>('getOrCreateDeviceIdentity');
    if (map == null || map['deviceId'] == null || map['publicKeyPem'] == null) {
      throw Exception('Unable to initialize hardware device identity');
    }

    _cachedIdentity = DeviceIdentity(
      deviceId: map['deviceId'].toString(),
      publicKeyPem: map['publicKeyPem'].toString(),
      deviceModel: map['deviceModel']?.toString() ?? 'Android',
      osVersion: map['osVersion']?.toString() ?? 'Android',
    );
    return _cachedIdentity!;
  }

  Future<String?> requestPlayIntegrityToken(String nonce) async {
    try {
      final token = await _channel.invokeMethod<String>('requestPlayIntegrityToken', {
        'nonce': nonce,
      });
      if (token != null && token.isNotEmpty) return token;
    } catch (_) {}
    return null;
  }

  Future<DeviceIdentity> ensureDeviceRegistered({bool force = false}) async {
    final identity = await getOrCreateIdentity();
    if (_registeredThisSession && !force) return identity;

    final integrityToken = await requestPlayIntegrityToken(identity.deviceId);

    await ApiService().dio.post(
      '/attendance/device/register',
      data: {
        'deviceId': identity.deviceId,
        'publicKeyPem': identity.publicKeyPem,
        'deviceModel': identity.deviceModel,
        'osVersion': identity.osVersion,
        if (integrityToken != null) 'integrityToken': integrityToken,
      },
    );
    _registeredThisSession = true;
    return identity;
  }

  void clearRegistrationCache() {
    _registeredThisSession = false;
    _faceEnrolledVerified = false;
  }

  /// Automatically uploads the employee's first front-camera photo to
  /// POST /employees/me/face when faceEnrolledAt is empty so it appears
  /// immediately on the HR webpage and locks afterward.
  Future<Map<String, dynamic>?> enrollSelfFaceIfNeeded({
    required String photoDataUri,
    Map<String, dynamic>? userData,
    bool force = false,
  }) async {
    final emp = userData?['employee'];
    final bool localEnrolled = emp is Map &&
        (emp['faceEnrolled'] == true || emp['faceEnrolledAt'] != null);
    if (!force && (_faceEnrolledVerified || localEnrolled)) {
      return null;
    }

    final identity = await ensureDeviceRegistered();
    try {
      final challengeRes = await ApiService().dio.get(
        '/attendance/challenge',
        queryParameters: {'deviceId': identity.deviceId},
      );
      final rawChallenge = challengeRes.data;
      final challengeData = (rawChallenge is Map && rawChallenge['data'] is Map)
          ? rawChallenge['data']
          : rawChallenge;
      final nonce = challengeData?['nonce']?.toString();
      if (nonce == null || nonce.isEmpty) {
        throw Exception('Failed to obtain server challenge nonce for face enrollment');
      }

      final timestamp = DateTime.now().millisecondsSinceEpoch;
      final basePayload = '$nonce|FACE_ENROLL|0.000000|0.000000|$timestamp';
      final signature = await _channel.invokeMethod<String>('signPunchPayload', {
        'basePayload': basePayload,
        'photoDataUri': photoDataUri,
      });
      if (signature == null || signature.isEmpty) {
        throw Exception('Failed to sign face enrollment request with device keystore');
      }
      final integrityToken = await requestPlayIntegrityToken(nonce);

      final res = await ApiService().dio.post(
        '/employees/me/face',
        data: {
          'photoBase64': photoDataUri,
          'filename': 'self-enroll.jpg',
          'punchNonce': nonce,
          'timestamp': timestamp,
          'deviceId': identity.deviceId,
          'deviceSignature': signature,
          if (integrityToken != null) 'integrityToken': integrityToken,
        },
      );
      final raw = res.data;
      final Map<String, dynamic> data = (raw is Map<String, dynamic>)
          ? (raw['data'] is Map<String, dynamic>
              ? Map<String, dynamic>.from(raw['data'] as Map)
              : Map<String, dynamic>.from(raw))
          : {};
      _faceEnrolledVerified = true;
      if (emp is Map) {
        emp['faceEnrolled'] = true;
        if (data['faceEnrolledAt'] != null) {
          emp['faceEnrolledAt'] = data['faceEnrolledAt'];
        }
        if (data['facePhotoUrl'] != null) {
          emp['facePhotoUrl'] = data['facePhotoUrl'];
        }
      }
      return data;
    } on DioException catch (e) {
      if (e.response?.statusCode == 403) {
        final msg = e.response?.data is Map
            ? (e.response?.data['message']?.toString() ?? '')
            : '';
        if (msg.toLowerCase().contains('already enrolled')) {
          _faceEnrolledVerified = true;
          if (emp is Map) emp['faceEnrolled'] = true;
          return null;
        }
      }
      final errMsg = e.response?.data is Map
          ? (e.response?.data['message']?.toString() ?? 'Face enrollment failed')
          : 'Face enrollment failed';
      throw Exception(errMsg);
    }
  }

  Future<void> syncPrePunchLiveLocation() async {
    try {
      final locResult = await LocationService.getCurrentLocation();
      if (!locResult.success || locResult.position == null || locResult.position!.isMocked) {
        return;
      }
      final pos = locResult.position!;
      await ApiService().dio.post(
        '/tracking/live',
        data: {
          'latitude': pos.latitude,
          'longitude': pos.longitude,
          'accuracy': pos.accuracy,
        },
      );
    } catch (_) {}
  }

  Future<dynamic> submitSignedAttendanceEvent({
    required String eventType,
    required double latitude,
    required double longitude,
    required double accuracyMeters,
    required bool isMocked,
    int? batteryPercentage,
    String? remarks,
    String? photoUrl,
    Map<String, dynamic>? userData,
  }) async {
    final identity = await ensureDeviceRegistered();

    if (eventType == 'CHECK_IN' && photoUrl != null && photoUrl.isNotEmpty) {
      await enrollSelfFaceIfNeeded(
        photoDataUri: photoUrl,
        userData: userData,
      );
    }

    final challengeRes = await ApiService().dio.get(
      '/attendance/challenge',
      queryParameters: {'deviceId': identity.deviceId},
    );
    final rawChallenge = challengeRes.data;
    final challengeData = (rawChallenge is Map && rawChallenge['data'] is Map)
        ? rawChallenge['data']
        : rawChallenge;
    final nonce = challengeData?['nonce']?.toString();
    if (nonce == null || nonce.isEmpty) {
      throw Exception('Failed to obtain server punch challenge nonce');
    }

    final timestamp = DateTime.now().millisecondsSinceEpoch;
    final basePayload =
        '$nonce|$eventType|${latitude.toStringAsFixed(6)}|${longitude.toStringAsFixed(6)}|$timestamp';

    final signature = await _channel.invokeMethod<String>('signPunchPayload', {
      'basePayload': basePayload,
      'photoDataUri': photoUrl ?? '',
    });
    if (signature == null || signature.isEmpty) {
      throw Exception('Failed to sign punch request with device keystore');
    }

    final integrityToken = await requestPlayIntegrityToken(nonce);

    return ApiService().dio.post(
      '/attendance/event',
      data: {
        'eventType': eventType,
        'latitude': latitude,
        'longitude': longitude,
        'accuracyMeters': accuracyMeters,
        'isMocked': isMocked,
        if (batteryPercentage != null) 'batteryPercentage': batteryPercentage,
        'punchNonce': nonce,
        'timestamp': timestamp,
        'deviceId': identity.deviceId,
        'deviceSignature': signature,
        if (integrityToken != null) 'integrityToken': integrityToken,
        'deviceModel': identity.deviceModel,
        'osVersion': identity.osVersion,
        if (remarks != null) 'remarks': remarks,
        if (photoUrl != null) 'photoUrl': photoUrl,
      },
    );
  }
}

// 独立设备测试入口，不由正式 App 入口导入，不连接业务后端。
import 'react-native-get-random-values';
import React, { useEffect, useState } from 'react';
import { AppRegistry, NativeModules, Text, View } from 'react-native';
import { createSecureStore } from '../src/auth/storage';
import { requestId } from '../src/auth/operations';
import { name } from '../app.json';

async function verifyNativeStorage() {
  await NativeModules.PrivateImages.verifyCleanup();
  console.info('NATIVE_IMAGE_CLEANUP_PASS');
  const first = createSecureStore('https://native-check.invalid/first');
  const second = createSecureStore('https://native-check.invalid/second');
  try {
    await first.reset();
    await second.reset();
    const id = requestId();
    if (!/^[a-f0-9]{48}$/.test(id) || id === requestId()) {
      throw new Error('RANDOM');
    }
    const credential = {
      token: 'n'.repeat(43),
      expiresAt: new Date(Date.now() + 60000).toISOString(),
    };
    await first.write({ active: credential, revocations: [], changes: [] });
    if ((await first.read()).active?.token !== credential.token) {
      throw new Error('ROUNDTRIP');
    }
    if ((await second.read()).active) {
      throw new Error('ENVIRONMENT_ISOLATION');
    }
    await first.write({
      revocations: [credential],
      changes: [{ account: 'native_check', key: id }],
    });
    const retired = await first.read();
    if (
      retired.active ||
      retired.revocations.length !== 1 ||
      retired.changes[0]?.key !== id
    ) {
      throw new Error('REVOCATION');
    }
    await first.reset();
    if (
      (await first.read()).active ||
      (await first.read()).revocations.length
    ) {
      throw new Error('CLEAR');
    }
  } finally {
    await first.reset();
    await second.reset();
  }
}

function NativeCheck() {
  const [result, setResult] = useState('RUNNING');
  useEffect(() => {
    verifyNativeStorage()
      .then(() => {
        console.info('NATIVE_SESSION_PASS');
        setResult('NATIVE_SESSION_PASS');
      })
      .catch(() => {
        console.info('NATIVE_SESSION_FAIL');
        setResult('NATIVE_SESSION_FAIL');
      });
  }, []);
  return (
    <View>
      <Text accessibilityRole="header">{result}</Text>
    </View>
  );
}
AppRegistry.registerComponent(name, () => NativeCheck);

// 独立设备测试入口；仅请求本机合成 PNG，不读取账号凭据，不由正式入口导入。
import React, { useEffect, useState } from 'react';
import { AppRegistry, Image, Text, View } from 'react-native';
import { ApiClient } from '../src/api/client';
import { name } from '../app.json';

function NativeAvatarCheck() {
  const [uri, setUri] = useState();
  useEffect(() => {
    (async () => {
      const baseUrl = 'http://10.0.2.2:8090';
      const response = await fetch(`${baseUrl}/users/me/avatar`);
      const raw = await response.blob();
      console.info(
        'NATIVE_AVATAR_METADATA',
        JSON.stringify({
          header: response.headers.get('content-type'),
          type: raw.type,
          size: raw.size,
        }),
      );
      const client = new ApiClient({ baseUrl });
      const image = await client.getImage('/users/me/avatar');
      const data = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error('FILE_READER'));
        reader.readAsDataURL(image);
      });
      setUri(data);
    })().catch(error =>
      console.info('NATIVE_AVATAR_FAIL', error.code || 'READ_OR_DECODE'),
    );
  }, []);
  return (
    <View>
      <Text>Avatar native check</Text>
      {uri ? (
        <Image
          source={{ uri }}
          accessibilityLabel="头像解码测试图"
          accessibilityHint="验证原生 PNG 图片读取和显示"
          accessibilityIgnoresInvertColors
          style={{ width: 128, height: 128 }}
          onLoad={event => {
            const source = event.nativeEvent.source;
            console.info(
              source.width > 0 && source.height > 0
                ? 'NATIVE_AVATAR_RENDER_PASS'
                : 'NATIVE_AVATAR_RENDER_FAIL',
            );
          }}
          onError={() => console.info('NATIVE_AVATAR_RENDER_FAIL')}
        />
      ) : null}
    </View>
  );
}
AppRegistry.registerComponent(name, () => NativeAvatarCheck);

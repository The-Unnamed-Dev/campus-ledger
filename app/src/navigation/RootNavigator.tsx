import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { SkeletonHomeScreen } from '../screens/SkeletonHomeScreen';
import { SkeletonDetailScreen } from '../screens/SkeletonDetailScreen';

// 骨架阶段仅注册两个测试路由；业务路由由对应故事 issue 添加。
export type RootStackParamList = {
  SkeletonHome: undefined;
  SkeletonDetail: { sampleId: string };
};

const Stack = createNativeStackNavigator<RootStackParamList>();

export function RootNavigator() {
  return (
    <Stack.Navigator
      initialRouteName="SkeletonHome"
      screenOptions={{ statusBarStyle: 'dark' }}
    >
      <Stack.Screen
        name="SkeletonHome"
        component={SkeletonHomeScreen}
        options={{ title: '骨架测试 · 首页' }}
      />
      <Stack.Screen
        name="SkeletonDetail"
        component={SkeletonDetailScreen}
        options={{ title: '骨架测试 · 详情' }}
      />
    </Stack.Navigator>
  );
}

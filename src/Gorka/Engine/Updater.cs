using System;
using System.Collections;
using System.Collections.Concurrent;
using System.Threading;
using System.Threading.Tasks;
using UnityEngine;

namespace DvMod.Gorka
{
    public class Updater : MonoBehaviour
    {
        private static int mainThreadId = -1;

        private static bool IsMainThread =>
            mainThreadId != -1 && Thread.CurrentThread.ManagedThreadId == mainThreadId;

        public void Start()
        {
            mainThreadId = Thread.CurrentThread.ManagedThreadId;
            StartCoroutine(CheckPlayerTransformCoro());
            StartCoroutine(CheckTrainsetsCoro());
            StartCoroutine(DeferredEventsCoro());
            StartCoroutine(HumpTickCoro());
            StartCoroutine(LocoControlCoro());
            StartCoroutine(JunctionSafetyCoro());
        }

        private static GameObject? rootObject;

        public static void Create()
        {
            mainThreadId = Thread.CurrentThread.ManagedThreadId;
            if (rootObject == null)
            {
                rootObject = new GameObject();
                GameObject.DontDestroyOnLoad(rootObject);
                rootObject.AddComponent<Updater>();
            }
        }

        public static void Destroy()
        {
            if (rootObject != null)
            {
                GameObject.Destroy(rootObject);
                rootObject = null;
            }
        }

        private IEnumerator CheckPlayerTransformCoro()
        {
            while (true)
            {
                yield return WaitFor.Seconds(0.1f);
                PlayerData.CheckTransform();
            }
        }

        private IEnumerator CheckTrainsetsCoro()
        {
            while (true)
            {
                // 10 updates per second is enough for the map and keeps the
                // main thread free while a train is rolling.
                yield return WaitFor.Seconds(0.1f);
                foreach (var trainset in Trainset.allSets)
                {
                    if (!trainset.firstCar.isStationary)
                    {
                        CarUpdater.MarkTrainsetAsDirty(trainset);
                    }
                }
            }
        }

        /// <summary>
        /// Keeps switch occupancy fresh so the map can paint occupied switches
        /// red and every switch command can refuse to throw under a car.
        /// </summary>
        private IEnumerator JunctionSafetyCoro()
        {
            while (true)
            {
                yield return WaitFor.Seconds(0.4f);
                JunctionSafety.Refresh();
            }
        }

        private IEnumerator DeferredEventsCoro()
        {
            while (true)
            {
                while (taskQueue.TryDequeue(out var action))
                    action();
                yield return null;
            }
        }

        private IEnumerator HumpTickCoro()
        {
            while (true)
            {
                HumpYard.Main.Tick();
                HumpYard.Extra.Tick();
                yield return WaitFor.Seconds(0.05f);
            }
        }

        private IEnumerator LocoControlCoro()
        {
            while (true)
            {
                LocoControl.Tick();
                yield return WaitFor.Seconds(0.1f);
            }
        }

        private static readonly ConcurrentQueue<Action> taskQueue = new ConcurrentQueue<Action>();

        public static Task RunOnMainThread(Action action)
        {
            // Already on the main thread (e.g. CarData helpers called from another
            // main-thread marshaller): run inline instead of deadlocking on ourselves.
            if (IsMainThread)
            {
                action();
                return Task.CompletedTask;
            }

            var tcs = new TaskCompletionSource<bool>();
            taskQueue.Enqueue(() =>
            {
                try
                {
                    action();
                    tcs.SetResult(true);
                }
                catch (Exception e)
                {
                    tcs.SetException(e);
                }
            });
            return tcs.Task;
        }

        public static Task<T> RunOnMainThread<T>(Func<T> func)
        {
            if (IsMainThread)
                return Task.FromResult(func());

            var tcs = new TaskCompletionSource<T>();
            taskQueue.Enqueue(() =>
            {
                try
                {
                    tcs.SetResult(func());
                }
                catch (Exception e)
                {
                    tcs.SetException(e);
                }
            });
            return tcs.Task;
        }
    }
}
